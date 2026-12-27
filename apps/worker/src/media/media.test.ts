import { describe, expect, test } from 'bun:test';
import { startLocalS3 } from '@1minitman/storage/testing';
import { getObjectBytes } from '@1minitman/storage';
import { decide, lengthLimitMs, purgePlanOf, type DecideInput } from './decide';
import {
  placeholderProviders,
  placeholderFaceMatcherFromProcess,
  placeholderProvidersFromProcess,
  PlaceholderProviderError,
  stripJpegMetadata,
} from './placeholders';
import { mediaStorageFromEnv } from './settings';
import { processErrorOf, storableDuration } from '../jobs/media-process';

const base: DecideInput = {
  kind: 'photo',
  durationMs: null,
  clipMaxSeconds: 30,
  voiceMaxSeconds: 20,
  chatVoiceMaxSeconds: 60,
  face: 'match',
  moderation: 'approved',
  colourFilterDetected: false,
  durationRequired: false,
};

describe('decide (rules 9, 10, 13)', () => {
  test('a matched, approved photo without a filter is active', () => {
    expect(decide(base)).toEqual({
      status: 'active',
      removeSlot: false,
      hideSlot: false,
      cases: [],
      reason: 'active',
    });
    expect(decide({ ...base, kind: 'voice_prompt', face: 'not_required' }).status).toBe('active');
  });

  test('over the length limit is rejected; config cannot raise the schema ceilings', () => {
    expect(decide({ ...base, kind: 'clip', durationMs: 31_000 }).reason).toBe('too_long');
    expect(decide({ ...base, kind: 'clip', durationMs: 30_000 }).status).toBe('active');
    expect(decide({ ...base, kind: 'clip', clipMaxSeconds: 15, durationMs: 16_000 }).reason).toBe(
      'too_long',
    );
    expect(
      decide({ ...base, kind: 'voice_prompt', face: 'not_required', durationMs: 20_001 }).reason,
    ).toBe('too_long');
    expect(
      lengthLimitMs({
        kind: 'clip',
        clipMaxSeconds: 60,
        voiceMaxSeconds: 20,
        chatVoiceMaxSeconds: 60,
      }),
    ).toBe(30_000);
    expect(
      lengthLimitMs({
        kind: 'voice_prompt',
        clipMaxSeconds: 30,
        voiceMaxSeconds: 99,
        chatVoiceMaxSeconds: 60,
      }),
    ).toBe(20_000);
    expect(
      lengthLimitMs({
        kind: 'photo',
        clipMaxSeconds: 30,
        voiceMaxSeconds: 20,
        chatVoiceMaxSeconds: 60,
      }),
    ).toBeNull();
    // An unmeasured duration is not refused here (a real transcoder measures it).
    expect(decide({ ...base, kind: 'clip', durationMs: null }).status).toBe('active');
  });

  test('P-0804: the messaging kinds: voice_intro as a voice prompt (20 s schema), chat_voice under chat.voice_max_seconds; a rejected chat image records a hit, a flagged one opens a case', () => {
    const voice = { ...base, face: 'not_required' as const };
    expect(decide({ ...voice, kind: 'voice_intro', durationMs: 20_000 }).status).toBe('active');
    expect(decide({ ...voice, kind: 'voice_intro', durationMs: 20_001 }).reason).toBe('too_long');
    expect(
      decide({ ...voice, kind: 'voice_intro', voiceMaxSeconds: 99, durationMs: 21_000 }).reason,
    ).toBe('too_long');
    expect(decide({ ...voice, kind: 'chat_voice', durationMs: 60_000 }).status).toBe('active');
    expect(decide({ ...voice, kind: 'chat_voice', durationMs: 60_001 }).reason).toBe('too_long');
    expect(
      decide({ ...voice, kind: 'chat_voice', chatVoiceMaxSeconds: 90, durationMs: 80_000 }).status,
    ).toBe('active');
    expect(storableDuration('voice_intro', 21_000)).toBeNull();
    expect(storableDuration('chat_voice', 80_000)).toBe(80_000);
    // A chat image: rejected is unusable with one rule hit and no case; flagged is a case, no hit.
    const image = { ...base, kind: 'chat_image' as const, face: 'not_required' as const };
    expect(decide({ ...image, moderation: 'rejected' })).toMatchObject({
      status: 'rejected',
      cases: [],
      abuseHit: true,
    });
    const flagged = decide({ ...image, moderation: 'flagged' });
    expect(flagged).toMatchObject({ status: 'processing', cases: ['media_review'] });
    expect(flagged.abuseHit).toBeUndefined();
    expect(decide(image).status).toBe('active');
    // A rejected profile photo or voice records no hit (only chat images, as ruled).
    expect(decide({ ...base, moderation: 'rejected' }).abuseHit).toBeUndefined();
    expect(
      decide({ ...voice, kind: 'chat_voice', moderation: 'rejected' }).abuseHit,
    ).toBeUndefined();
  });

  test('moderation rejected, or a photo with a colour filter, is rejected and loses its slot', () => {
    expect(decide({ ...base, moderation: 'rejected' })).toMatchObject({
      status: 'rejected',
      removeSlot: true,
      reason: 'moderation_rejected',
    });
    expect(decide({ ...base, colourFilterDetected: true })).toMatchObject({
      status: 'rejected',
      removeSlot: true,
      reason: 'colour_filter',
    });
    expect(decide({ ...base, kind: 'clip', colourFilterDetected: true }).status).toBe('active');
  });

  test('a face that does not match loses its slot and waits for a review request (rule 10)', () => {
    expect(decide({ ...base, face: 'no_match' })).toEqual({
      status: 'processing',
      removeSlot: true,
      hideSlot: false,
      cases: [],
      reason: 'face_no_match',
    });
  });

  test('flagged moderation and a face for manual review wait, hidden, with a case each', () => {
    expect(decide({ ...base, moderation: 'flagged' })).toMatchObject({
      status: 'processing',
      hideSlot: true,
      cases: ['media_review'],
    });
    expect(decide({ ...base, face: 'manual_review' }).cases).toEqual(['face_mismatch_review']);
    expect(decide({ ...base, moderation: 'flagged', face: 'manual_review' }).cases).toEqual([
      'media_review',
      'face_mismatch_review',
    ]);
  });
});

// P-1054 (TRX-830): M5's length check and M2's purge schedule, as pure rules.
describe('decide and the purge plan (P-1054)', () => {
  test('a timed kind without a duration is rejected (duration_unknown)', () => {
    const required = { ...base, durationRequired: true, face: 'not_required' as const };
    for (const kind of ['clip', 'voice_prompt', 'voice_intro', 'chat_voice'] as const) {
      expect(decide({ ...required, kind, durationMs: null })).toEqual({
        status: 'rejected',
        removeSlot: true,
        hideSlot: false,
        cases: [],
        reason: 'duration_unknown',
      });
      // Measured: the length limit decides, as before.
      expect(decide({ ...required, kind, durationMs: 4_000 }).status).toBe('active');
    }
    // Untimed kinds need no length.
    expect(decide({ ...required, kind: 'photo', face: 'match', durationMs: null }).status).toBe(
      'active',
    );
    expect(decide({ ...required, kind: 'chat_image', durationMs: null }).status).toBe('active');
    // Outside production (not required) an unmeasured length passes.
    expect(decide({ ...base, kind: 'clip', durationMs: null }).status).toBe('active');
  });

  test('the outcome-to-reason mapping: a rejection for the moderation period, a face mismatch for its own, nothing else', () => {
    expect(purgePlanOf({ status: 'rejected', reason: 'too_long' })).toEqual({
      reason: 'pipeline_rejected',
      daysKey: 'media.moderation_purge_days',
      fallbackDays: 180,
    });
    for (const reason of ['moderation_rejected', 'colour_filter', 'duration_unknown'] as const) {
      expect(purgePlanOf({ status: 'rejected', reason })?.reason).toBe('pipeline_rejected');
    }
    expect(purgePlanOf({ status: 'processing', reason: 'face_no_match' })).toEqual({
      reason: 'face_no_match',
      daysKey: 'media.face_no_match_purge_days',
      fallbackDays: 30,
    });
    expect(purgePlanOf({ status: 'processing', reason: 'review' })).toBeNull();
    expect(purgePlanOf({ status: 'active', reason: 'active' })).toBeNull();
  });

  test('an attempt failure is recorded by a short code, never its message', () => {
    expect(processErrorOf(new PlaceholderProviderError())).toBe('provider_unavailable');
    expect(processErrorOf(new Error('u/some/key went wrong'))).toBe('process_failed');
    expect(processErrorOf('not an error')).toBe('process_failed');
  });
});

describe('stripJpegMetadata', () => {
  const segment = (marker: number, payload: number[]) => [
    0xff,
    marker,
    0,
    payload.length + 2,
    ...payload,
  ];
  const exif = segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, 1, 2, 3]);
  const iptc = segment(0xed, [9, 9]);
  const icc = segment(0xe2, [...Array.from('ICC_PROFILE\0', (c) => c.charCodeAt(0)), 1, 1, 7]);
  const quant = segment(0xdb, [1, 2, 3, 4]);
  const scan = [0xff, 0xda, 0, 4, 5, 6, 0xaa, 0xbb, 0xff, 0xd9];

  test('removes EXIF (APP1) and IPTC (APP13) and keeps the rest byte for byte', () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, ...exif, ...icc, ...iptc, ...quant, ...scan]);
    expect([...stripJpegMetadata(jpeg)!]).toEqual([0xff, 0xd8, ...icc, ...quant, ...scan]);
  });

  test('P-1055: MPF, every other APPn and comments go; JFIF, ICC and Adobe stay', () => {
    // JFIF 1.01, no units, 1:1, and a 0 x 0 thumbnail: the one APP0 kept.
    const jfif = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    const mpf = segment(0xe2, [0x4d, 0x50, 0x46, 0, 1, 2]);
    const app3 = segment(0xe3, [3]);
    const app15 = segment(0xef, [15]);
    const comment = segment(
      0xfe,
      Array.from('taken at home', (c) => c.charCodeAt(0)),
    );
    const adobe = segment(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65]);
    const jpeg = Uint8Array.from([
      0xff,
      0xd8,
      ...jfif,
      ...exif,
      ...mpf,
      ...icc,
      ...app3,
      ...comment,
      ...adobe,
      ...app15,
      ...quant,
      ...scan,
    ]);
    expect([...stripJpegMetadata(jpeg)!]).toEqual([
      0xff,
      0xd8,
      ...jfif,
      ...icc,
      ...adobe,
      ...quant,
      ...scan,
    ]);
  });

  test('review of #1024: an APP0 with a thumbnail (JFXX, or JFIF with one) goes', () => {
    const jfxx = segment(0xe0, [0x4a, 0x46, 0x58, 0x58, 0, 0x10, 0xff, 0xd8, 0xff, 0xd9]);
    const thumbed = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 9, 9, 9]);
    // Each rule alone: JFIF of the right size with a 1 x 1 thumbnail declared, and JFIF with no
    // thumbnail but bytes after it.
    const declared = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1]);
    const trailing = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 7]);
    const jpeg = Uint8Array.from([
      0xff,
      0xd8,
      ...jfxx,
      ...thumbed,
      ...declared,
      ...trailing,
      ...quant,
      ...scan,
    ]);
    expect([...stripJpegMetadata(jpeg)!]).toEqual([0xff, 0xd8, ...quant, ...scan]);
  });

  test('P-1055: nothing after the first End of Image is kept (MPF images with their own EXIF)', () => {
    const second = [0xff, 0xd8, ...exif, ...quant, ...scan];
    const jpeg = Uint8Array.from([0xff, 0xd8, ...quant, ...scan, ...second]);
    expect([...stripJpegMetadata(jpeg)!]).toEqual([0xff, 0xd8, ...quant, ...scan]);
  });

  test('P-1055: stuffed bytes, restarts and a progressive second scan are copied as image data', () => {
    const data = [0xff, 0xda, 0, 4, 5, 6, 0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33];
    const table = segment(0xc4, [1, 2]);
    const second = [0xff, 0xda, 0, 4, 7, 8, 0x44, 0xff, 0xd9];
    const jpeg = Uint8Array.from([0xff, 0xd8, ...quant, ...data, ...exif, ...table, ...second]);
    expect([...stripJpegMetadata(jpeg)!]).toEqual([
      0xff,
      0xd8,
      ...quant,
      ...data,
      ...table,
      ...second,
    ]);
  });

  test('P-1055: anything that is not a well-formed JPEG is null (the caller refuses it)', () => {
    expect(stripJpegMetadata(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(stripJpegMetadata(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, 50, 1]))).toBeNull();
    expect(stripJpegMetadata(Uint8Array.from([0xff, 0xd8, 0x00, 0x00, 0, 0]))).toBeNull();
    // No End of Image: a cut-off file.
    expect(
      stripJpegMetadata(Uint8Array.from([0xff, 0xd8, ...quant, 0xff, 0xda, 0, 4, 5, 6, 1])),
    ).toBeNull();
    expect(stripJpegMetadata(Uint8Array.from([0xff, 0xd8, ...quant]))).toBeNull();
  });
});

describe('placeholderProviders (GAP-MOD04-04)', () => {
  test('outside production: JPEG metadata stripped, face match, approved', async () => {
    const providers = placeholderProviders('local');
    const jpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9,
    ]);
    const out = await providers.transcoder.process({
      kind: 'photo',
      mime: 'image/jpeg',
      bytes: jpeg,
    });
    expect(out.renditions).toEqual([
      {
        name: 'original.jpg',
        mime: 'image/jpeg',
        bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9]),
      },
    ]);
    expect(out.durationMs).toBeNull();
    // P-1055: a JPEG it cannot read is refused, never stored with its metadata.
    expect(
      providers.transcoder.process({
        kind: 'photo',
        mime: 'image/jpeg',
        bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, 9, 1]),
      }),
    ).rejects.toThrow('not a well-formed JPEG');
    const audio = await providers.transcoder.process({
      kind: 'voice_prompt',
      mime: 'audio/x-unknown',
      bytes: Uint8Array.from([1]),
    });
    expect(audio.renditions[0]!.name).toBe('original.bin');
    expect(
      (
        await providers.faceMatcher.compare({
          userId: 'u',
          kind: 'photo',
          rendition: out.renditions[0]!,
        })
      ).result,
    ).toBe('match');
    expect(
      (await providers.moderator.review({ kind: 'photo', rendition: out.renditions[0]! })).result,
    ).toBe('approved');
  });

  test('P-1106: a photo gets avatar, card and full as the same cleaned bytes (no resize until the vendor lands); other kinds get none', async () => {
    const providers = placeholderProviders('local');
    const jpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9,
    ]);
    const clean = Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9]);
    const photo = await providers.transcoder.process({
      kind: 'photo',
      mime: 'image/jpeg',
      bytes: jpeg,
    });
    expect(photo.sized).toEqual({
      avatar: { name: 'avatar.jpg', mime: 'image/jpeg', bytes: clean },
      card: { name: 'card.jpg', mime: 'image/jpeg', bytes: clean },
      full: { name: 'full.jpg', mime: 'image/jpeg', bytes: clean },
    });
    expect(photo.renditions[0]!.name).toBe('original.jpg');
    for (const kind of ['chat_image', 'clip', 'voice_prompt'] as const) {
      const out = await providers.transcoder.process({ kind, mime: 'image/jpeg', bytes: jpeg });
      expect(out.sized).toBeNull();
    }
  });

  test('in production every call refuses', () => {
    const providers = placeholderProviders('production');
    const rendition = { name: 'x', mime: 'image/jpeg', bytes: new Uint8Array() };
    expect(() =>
      providers.transcoder.process({ kind: 'photo', mime: 'image/jpeg', bytes: new Uint8Array() }),
    ).toThrow(PlaceholderProviderError);
    expect(() => providers.faceMatcher.compare({ userId: 'u', kind: 'photo', rendition })).toThrow(
      PlaceholderProviderError,
    );
    expect(() => providers.moderator.review({ kind: 'photo', rendition })).toThrow(
      PlaceholderProviderError,
    );
  });
});

describe('mediaStorageFromEnv', () => {
  test('names what is missing, never values', () => {
    expect(mediaStorageFromEnv({ APP_ENV: 'local', R2_ACCESS_KEY_ID: 'id' })).toEqual({
      ok: false,
      missing: ['R2_ACCOUNT_ID', 'R2_SECRET_ACCESS_KEY'],
    });
  });

  test('outside local a missing bucket name is missing, never a default (P-0532)', () => {
    const keys = { R2_ACCOUNT_ID: 'acc', R2_ACCESS_KEY_ID: 'id', R2_SECRET_ACCESS_KEY: 's' };
    for (const APP_ENV of [undefined, 'dev', 'demo', 'staging', 'production'] as const) {
      expect(mediaStorageFromEnv({ APP_ENV, ...keys, R2_BUCKET_VARIANTS: 'v' })).toEqual({
        ok: false,
        missing: ['R2_BUCKET_QUARANTINE', 'R2_BUCKET_ORIGINALS'],
      });
    }
    const set = mediaStorageFromEnv({
      APP_ENV: 'staging',
      ...keys,
      R2_BUCKET_QUARANTINE: 'staging-media-quarantine',
      R2_BUCKET_ORIGINALS: 'staging-media-originals',
      R2_BUCKET_VARIANTS: 'staging-media-variants',
    });
    if (!set.ok) throw new Error('expected storage');
    expect(set.targets.originals.bucket).toBe('staging-media-originals');
  });

  test('the three buckets, with the .env.example names by default on a local machine', () => {
    const storage = mediaStorageFromEnv({
      APP_ENV: 'local',
      R2_ACCOUNT_ID: 'acc',
      R2_ACCESS_KEY_ID: 'id',
      R2_SECRET_ACCESS_KEY: 's',
    });
    if (!storage.ok) throw new Error('expected storage');
    expect(storage.targets.quarantine.endpoint).toBe('https://acc.r2.cloudflarestorage.com');
    expect([
      storage.targets.quarantine.bucket,
      storage.targets.originals.bucket,
      storage.targets.variants.bucket,
    ]).toEqual(['media-quarantine', 'media-originals', 'media-variants']);
    const named = mediaStorageFromEnv({
      APP_ENV: 'local',
      R2_ENDPOINT: 'http://x',
      R2_ACCESS_KEY_ID: 'id',
      R2_SECRET_ACCESS_KEY: 's',
      R2_BUCKET_VARIANTS: 'v2',
    });
    if (!named.ok) throw new Error('expected storage');
    expect([named.targets.variants.bucket, named.targets.variants.endpoint]).toEqual([
      'v2',
      'http://x',
    ]);
  });
});

describe('getObjectBytes', () => {
  test('reads the bytes, null when absent', async () => {
    const local = startLocalS3();
    try {
      const target = {
        endpoint: local.endpoint,
        credentials: { ...local.credentials, region: 'auto' },
        bucket: 'b',
      };
      local.seed('b', 'u/x/1', Uint8Array.from([1, 2, 3]), 'image/jpeg');
      expect(await getObjectBytes(target, 'u/x/1')).toEqual(Uint8Array.from([1, 2, 3]));
      expect(await getObjectBytes(target, 'u/x/none')).toBeNull();
    } finally {
      await local.stop();
    }
  });
});

describe('storableDuration', () => {
  test('keeps a duration within the schema, drops one above it', () => {
    expect(storableDuration('clip', 30_000)).toBe(30_000);
    expect(storableDuration('clip', 30_001)).toBeNull();
    expect(storableDuration('voice_prompt', 20_000)).toBe(20_000);
    expect(storableDuration('voice_prompt', 20_001)).toBeNull();
    expect(storableDuration('photo', 99_999)).toBe(99_999);
    expect(storableDuration('clip', null)).toBeNull();
  });
});

describe('placeholderProvidersFromProcess', () => {
  test("follows the process's APP_ENV, which is required (P-1132)", async () => {
    const rendition = { name: 'x', mime: 'image/jpeg', bytes: new Uint8Array() };
    expect(() =>
      placeholderProvidersFromProcess({ APP_ENV: 'production' }).moderator.review({
        kind: 'photo',
        rendition,
      }),
    ).toThrow(PlaceholderProviderError);
    expect(
      (
        await placeholderProvidersFromProcess({ APP_ENV: 'local' }).moderator.review({
          kind: 'photo',
          rendition,
        })
      ).result,
    ).toBe('approved');
    // P-1132: no APP_ENV is refused, never read as local.
    expect(() => placeholderProvidersFromProcess({})).toThrow(/APP_ENV/);
  });
});

describe('placeholderFaceMatcherFromProcess', () => {
  test('matches every face, and refuses in production', async () => {
    const rendition = { name: 'x', mime: 'image/jpeg', bytes: new Uint8Array() };
    const local = await placeholderFaceMatcherFromProcess({ APP_ENV: 'local' }).compare({
      userId: 'u',
      kind: 'photo',
      rendition,
    });
    expect(local.result).toBe('match');
    expect(() =>
      placeholderFaceMatcherFromProcess({ APP_ENV: 'production' }).compare({
        userId: 'u',
        kind: 'photo',
        rendition,
      }),
    ).toThrow();
  });
});

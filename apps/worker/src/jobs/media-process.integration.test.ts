import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sha256Hex } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import { sql } from 'drizzle-orm';
import type { MediaProviders, TranscodeResult } from '../media/ports';
import { placeholderProviders } from '../media/placeholders';
import { BLURRED_FILE, PLACEHOLDER_BLURRED_JPEG } from '../media/blur';
import { JPEG_64X48 } from '../media/blur-fixtures.test-support';
import { pollMediaPipeline } from '../media/poller';
import type { MediaStorage } from '../media/settings';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  createMediaProcess,
  HASH_MISMATCH_LABEL,
  renditionKey,
  stripRenditions,
  UNREADABLE_CONTAINER_LABEL,
} from './media-process';
import {
  android,
  ANDROID_GPS,
  build,
  DEVICE,
  heic,
  IPHONE_GPS,
  m4a,
} from '../media/mp4-test-fixtures';

/** P-1481: a clip and a recording as phones write them, location and all. */
const ANDROID_CLIP = build(android());
const M4A_VOICE = build(m4a());

describe.skipIf(!databaseTestsReady)('media.process on PostgreSQL and S3 (MOD-04-WRK-01)', () => {
  let worker: Database;
  const s3 = startLocalS3();
  const run = crypto.randomUUID().slice(0, 8);
  const target = (bucket: string) => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
  });
  const storage = (): MediaStorage => ({
    ok: true,
    targets: {
      quarantine: target('media-quarantine'),
      originals: target('media-originals'),
      variants: target('media-variants'),
    },
  });
  const JPEG = Uint8Array.from([
    0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9,
  ]);
  const STRIPPED = Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9]);

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await worker.db.execute(sql`DELETE FROM users WHERE email LIKE ${`media.${run}.%`}`);
    await worker.close();
    await s3.stop();
  });

  let n = 0;
  /** With a face template by default: face matching runs only against one (TRX-226). */
  const newMember = async (withTemplate = true) => {
    n += 1;
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
      VALUES (${`media.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, 'NG')
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Med${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    if (withTemplate) {
      await worker.db.execute(sql`
        INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc)
        VALUES (${row!.id}::uuid, 'test', '\\x01'::bytea)`);
    }
    return row!.id;
  };
  /** An upload the API has completed: in quarantine, `processing`, with a slot for photos and clips. */
  const upload = async (
    memberId: string,
    kind: 'photo' | 'clip' | 'voice_prompt' | 'voice_intro' | 'chat_voice' | 'chat_image',
    position = 1,
    options: { bytes?: Uint8Array; mime?: string } = {},
  ) => {
    // P-1481: a clip is an Android MP4 and a recording an M4A, each with its location metadata;
    // a photo a JPEG. With the SHA-256 complete checked (P-1053: the job hashes it).
    const image = kind === 'photo' || kind === 'chat_image';
    const mime =
      options.mime ?? (image ? 'image/jpeg' : kind === 'clip' ? 'video/mp4' : 'audio/mp4');
    const body = options.bytes ?? (image ? JPEG : kind === 'clip' ? ANDROID_CLIP : M4A_VOICE);
    const [asset] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, sha256)
      VALUES (${memberId}::uuid, ${kind}::media_kind_t, ${`tmp/${run}/${crypto.randomUUID()}`},
              ${mime}, ${body.length}, 'processing', decode(${sha256Hex(body)}, 'hex'))
      RETURNING id::text AS id`);
    const id = asset!.id;
    const key = `u/${memberId}/${id}`;
    await worker.db.execute(
      sql`UPDATE media_assets SET storage_key = ${key} WHERE id = ${id}::uuid`,
    );
    s3.seed('media-quarantine', key, body, mime);
    if (kind === 'photo' || kind === 'clip') {
      await worker.db.execute(sql`
        INSERT INTO profile_media (user_id, media_id, kind, position)
        VALUES (${memberId}::uuid, ${id}::uuid, ${kind}::media_kind_t, ${position})`);
    }
    return id;
  };
  const asset = async (id: string) => {
    const [row] = await worker.db.execute<Record<string, unknown>>(sql`
      SELECT status::text AS status, face_match::text AS face_match,
             moderation_status::text AS moderation_status, duration_ms, variants,
             (SELECT hidden_reason FROM profile_media WHERE media_id = a.id) AS hidden_reason,
             EXISTS (SELECT 1 FROM profile_media WHERE media_id = a.id) AS slotted,
             (SELECT array_agg(kind::text ORDER BY kind::text) FROM moderation_cases WHERE source_id = a.id) AS cases
        FROM media_assets a WHERE id = ${id}::uuid`);
    return row!;
  };
  const strength = async (memberId: string) => {
    const [row] = await worker.db.execute<{ s: number }>(
      sql`SELECT profile_strength AS s FROM profiles WHERE user_id = ${memberId}::uuid`,
    );
    return Number(row!.s);
  };
  const providers = (
    overrides: Partial<{
      face: string;
      moderation: string;
      durationMs: number | null;
      blurred: TranscodeResult['blurred'];
    }> = {},
  ): MediaProviders => {
    const base = placeholderProviders('local');
    return {
      transcoder: {
        process: async (input) => {
          const out: TranscodeResult = await base.transcoder.process(input);
          return {
            ...out,
            durationMs: overrides.durationMs ?? out.durationMs,
            ...('blurred' in overrides ? { blurred: overrides.blurred } : {}),
          };
        },
      },
      faceMatcher: {
        compare: async () => ({
          result: (overrides.face ?? 'match') as never,
          score: 0.5,
          faceCount: 1,
        }),
      },
      moderator: {
        review: async () => ({
          result: (overrides.moderation ?? 'approved') as never,
          labels: { test: true },
          aiGeneratedScore: 0.1,
        }),
      },
    };
  };
  const runJob = (mediaId: string, p: MediaProviders) =>
    createMediaProcess({ storage, providers: () => p }).handle(
      { media_id: mediaId },
      { database: worker, logger: recordingLogger() },
    );

  test('with no face template yet, no match is required: the photo can be accepted before the face check', async () => {
    const member = await newMember(false);
    const id = await upload(member, 'photo');
    // The matcher would refuse it; it is not asked.
    await runJob(id, providers({ face: 'no_match' }));
    expect(await asset(id)).toMatchObject({
      status: 'active',
      face_match: 'not_required',
      slotted: true,
    });
  });

  test('a deleted template is not a live one: no match is required', async () => {
    const member = await newMember();
    await worker.db.execute(
      sql`UPDATE face_templates SET deleted_at = now() WHERE user_id = ${member}::uuid`,
    );
    const id = await upload(member, 'photo');
    await runJob(id, providers({ face: 'no_match' }));
    expect(await asset(id)).toMatchObject({ status: 'active', face_match: 'not_required' });
  });

  test('a matched, approved photo becomes active: metadata stripped, rendition stored, strength recomputed', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    expect(await strength(member)).toBe(0);
    await runJob(id, providers());
    const row = await asset(id);
    expect(row).toMatchObject({
      status: 'active',
      face_match: 'match',
      moderation_status: 'approved',
      slotted: true,
      cases: null,
    });
    const key = renditionKey(member, id, 'original.jpg');
    const blurredKey = renditionKey(member, id, BLURRED_FILE);
    const sized = (size: string) => ({
      key: renditionKey(member, id, `${size}.jpg`),
      mime: 'image/jpeg',
      bytes: STRIPPED.length,
      sha256: sha256Hex(STRIPPED),
    });
    // P-1054: each rendition carries its SHA-256 (media.transcribe checks the review one).
    expect(row.variants).toEqual({
      review: { key, mime: 'image/jpeg', bytes: STRIPPED.length, sha256: sha256Hex(STRIPPED) },
      blurred: {
        key: blurredKey,
        mime: 'image/jpeg',
        bytes: PLACEHOLDER_BLURRED_JPEG.length,
        sha256: sha256Hex(PLACEHOLDER_BLURRED_JPEG),
      },
      // P-1106: the placeholder's named sizes are the same cleaned bytes (GAP-MOD04-04/15).
      avatar: sized('avatar'),
      card: sized('card'),
      full: sized('full'),
    });
    expect(s3.objects.get(`media-variants/${key}`)?.body).toEqual(STRIPPED);
    expect(s3.objects.get(`media-variants/${blurredKey}`)?.body).toEqual(PLACEHOLDER_BLURRED_JPEG);
    // photos: 1 of min(3, BASIC's 1) = 40
    expect(await strength(member)).toBe(40);
  });

  test('P-1106: a processed photo stores avatar, card and full under their names, each hashed; review stays the first rendition', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    const rendition = (name: string, bytes: number[], mime = 'image/webp') => ({
      name,
      mime,
      bytes: Uint8Array.from(bytes),
    });
    const sized = {
      avatar: rendition('avatar.webp', [1, 2]),
      card: rendition('card.avif', [3, 4, 5], 'image/avif'),
      full: rendition('full.webp', [6, 7, 8, 9]),
    };
    const seen: string[] = [];
    const base = providers();
    await runJob(id, {
      ...base,
      transcoder: {
        process: async (input) => ({ ...(await base.transcoder.process(input)), sized }),
      },
      moderator: {
        review: async ({ rendition: r }) => {
          seen.push(r.name);
          return { result: 'approved', labels: {}, aiGeneratedScore: null };
        },
      },
    });
    // The moderator looked at the first rendition, never a named size.
    expect(seen).toEqual(['original.jpg']);
    const variants = (await asset(id)).variants as Record<
      string,
      { key: string; mime: string; bytes: number; sha256: string }
    >;
    expect(variants.review!.key).toBe(renditionKey(member, id, 'original.jpg'));
    for (const [size, r] of Object.entries(sized)) {
      const key = renditionKey(member, id, r.name);
      expect(variants[size]).toEqual({
        key,
        mime: r.mime,
        bytes: r.bytes.length,
        sha256: sha256Hex(r.bytes),
      });
      const stored = s3.objects.get(`media-variants/${key}`);
      expect(stored?.body).toEqual(r.bytes);
    }
    // A chat image keeps the review rendition only, whatever the transcoder makes.
    const image = await upload(member, 'chat_image');
    await runJob(image, {
      ...base,
      transcoder: {
        process: async (input) => ({ ...(await base.transcoder.process(input)), sized }),
      },
    });
    expect(Object.keys((await asset(image)).variants as object)).toEqual(['review']);
  });

  test('moderation labels are merged into what is already there', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    await worker.db.execute(
      sql`UPDATE media_assets SET moderation_labels = '{"earlier": 1}'::jsonb WHERE id = ${id}::uuid`,
    );
    await runJob(id, providers());
    const [row] = await worker.db.execute<{ labels: unknown }>(
      sql`SELECT moderation_labels AS labels FROM media_assets WHERE id = ${id}::uuid`,
    );
    expect(row!.labels).toEqual({ earlier: 1, test: true });
  });

  test('a repeat run of a processed asset changes nothing', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    await runJob(id, providers());
    await runJob(id, providers({ moderation: 'rejected' }));
    expect((await asset(id)).status).toBe('active');
  });

  test('flagged moderation and a face for manual review wait, hidden, with a case each', async () => {
    const member = await newMember();
    const first = await upload(member, 'photo', 1);
    const second = await upload(member, 'photo', 2);
    await runJob(second, providers({ moderation: 'flagged', face: 'manual_review' }));
    expect(await asset(second)).toMatchObject({
      status: 'processing',
      moderation_status: 'flagged',
      face_match: 'manual_review',
      hidden_reason: 'moderation',
      cases: ['face_mismatch_review', 'media_review'],
    });
    const [kase] = await worker.db.execute<Record<string, unknown>>(sql`
      SELECT country::text AS country, status::text AS status, subject_user_id::text AS subject,
             sla_due_at > now() + interval '23 hours' AS sla FROM moderation_cases WHERE source_id = ${second}::uuid LIMIT 1`);
    expect(kase).toEqual({ country: 'NG', status: 'queued', subject: member, sla: true });
    // The first photo is untouched, and the waiting one is not sent again.
    expect((await asset(first)).status).toBe('processing');
    const sent: string[] = [];
    await pollMediaPipeline({
      database: worker,
      queue: {
        upsert: async (_n: string, data: object) => (
          sent.push((data as { media_id: string }).media_id),
          { jobs: ['job'], updated: 0, inserted: 1 }
        ),
      } as never,
      batchSize: 1000,
    });
    expect(sent).toContain(first);
    expect(sent).not.toContain(second);
  });

  test('a main photo for review waits with its case, still main and not hidden (CHECK)', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo', 1);
    await worker.db.execute(
      sql`UPDATE profile_media SET is_main = true WHERE media_id = ${id}::uuid`,
    );
    await runJob(id, providers({ moderation: 'flagged' }));
    expect(await asset(id)).toMatchObject({
      status: 'processing',
      moderation_status: 'flagged',
      hidden_reason: null,
      cases: ['media_review'],
    });
    const [slot] = await worker.db.execute<{ is_main: boolean }>(
      sql`SELECT is_main FROM profile_media WHERE media_id = ${id}::uuid`,
    );
    expect(slot!.is_main).toBe(true);
  });

  test('an asset settled or deleted while it was being processed is left as it is', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    // The moderator answers after someone else has already settled the asset.
    const racing: MediaProviders = {
      ...providers({ moderation: 'rejected' }),
      moderator: {
        review: async () => {
          await worker.db.execute(sql`
            UPDATE media_assets SET status = 'active', face_match = 'match', moderation_status = 'approved'
             WHERE id = ${id}::uuid`);
          return { result: 'rejected', labels: {}, aiGeneratedScore: null };
        },
      },
    };
    await runJob(id, racing);
    expect(await asset(id)).toMatchObject({
      status: 'active',
      moderation_status: 'approved',
      slotted: true,
      cases: null,
    });
    const deleted = await upload(member, 'photo', 2);
    const deleting: MediaProviders = {
      ...providers({ moderation: 'rejected' }),
      moderator: {
        review: async () => {
          await worker.db.execute(
            sql`UPDATE media_assets SET deleted_at = now() WHERE id = ${deleted}::uuid`,
          );
          return { result: 'rejected', labels: {}, aiGeneratedScore: null };
        },
      },
    };
    await runJob(deleted, deleting);
    expect(await asset(deleted)).toMatchObject({
      status: 'processing',
      moderation_status: 'pending',
      slotted: true,
    });
  });

  test('a face that does not match loses its slot and waits (rule 10)', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    await runJob(id, providers({ face: 'no_match' }));
    expect(await asset(id)).toMatchObject({
      status: 'processing',
      face_match: 'no_match',
      slotted: false,
      cases: null,
    });
  });

  test('a clip over its limit is rejected and loses its slot (rule 13)', async () => {
    const member = await newMember();
    const id = await upload(member, 'clip');
    await runJob(id, providers({ durationMs: 31_000 }));
    expect(await asset(id)).toMatchObject({
      status: 'rejected',
      // Above the schema's 30 s it cannot be stored; the rejection is what counts.
      duration_ms: null,
      slotted: false,
    });
  });

  test('P-1481 (GAP-MOD04-47): a clip and a recording are stored without their location and device metadata', async () => {
    const member = await newMember();
    for (const [kind, needles] of [
      ['clip', [ANDROID_GPS, 'Android 15']],
      ['voice_prompt', [IPHONE_GPS]],
    ] as const) {
      const id = await upload(member, kind, kind === 'clip' ? 2 : 1);
      await runJob(id, providers({ durationMs: 4_000 }));
      const row = await asset(id);
      expect({ kind, status: row.status }).toEqual({ kind, status: 'active' });
      const variants = row.variants as Record<string, { key: string }>;
      const stored = s3.objects.get(`media-variants/${variants.review!.key}`)!;
      const seen = String.fromCharCode(...stored.body);
      for (const needle of needles)
        expect({ kind, needle, kept: seen.includes(needle) }).toEqual({
          kind,
          needle,
          kept: false,
        });
    }
  });

  test('P-1481: a container that cannot be read is refused at once, never stored: deleted, rejected, slot removed', async () => {
    const member = await newMember();
    // JPEG bytes labelled video/mp4: no box structure to strip.
    const id = await upload(member, 'clip', 1, { bytes: JPEG });
    const key = `u/${member}/${id}`;
    const logger = recordingLogger();
    await createMediaProcess({ storage, providers: () => providers() }).handle(
      { media_id: id },
      { database: worker, logger },
    );
    const [labels] = await worker.db.execute<{ labels: unknown }>(
      sql`SELECT moderation_labels AS labels, process_attempts FROM media_assets WHERE id = ${id}::uuid`,
    );
    expect({
      quarantine: s3.objects.has(`media-quarantine/${key}`),
      variants: [...s3.objects.keys()].filter((k) =>
        k.startsWith(`media-variants/u/${member}/${id}`),
      ),
      asset: await asset(id),
      labels: labels!.labels,
      logged: logger.lines.map((line) => [line.message, line.fields]),
    }).toMatchObject({
      quarantine: false,
      variants: [],
      asset: { status: 'rejected', slotted: false, variants: {} },
      labels: UNREADABLE_CONTAINER_LABEL,
      logged: [
        [
          'media refused: the container cannot be read',
          { media_id: id, outcome: 'unreadable_container' },
        ],
      ],
    });
  });

  test('P-1482 (GAP-MOD04-58): a HEIC photo is stored in every size without its Exif and XMP', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo', 1, { bytes: heic(), mime: 'image/heic' });
    await runJob(id, providers());
    const row = await asset(id);
    expect(row.status).toBe('active');
    const variants = Object.values(row.variants as Record<string, { key: string; mime: string }>);
    const heics = variants.filter((variant) => variant.mime === 'image/heic');
    // Every HEIC rendition stored (the placeholder keeps the type), none with the location.
    expect(heics.length).toBeGreaterThan(0);
    for (const variant of heics) {
      const seen = Buffer.from(s3.objects.get(`media-variants/${variant.key}`)!.body).toString(
        'latin1',
      );
      expect({
        key: variant.key,
        kept: [IPHONE_GPS, ANDROID_GPS, DEVICE].filter((s) => seen.includes(s)),
      }).toEqual({
        key: variant.key,
        kept: [],
      });
    }
  });

  test('P-1482: stripRenditions cleans the renditions, the named sizes and the blurred copy; any unreadable one refuses all', () => {
    const still = { mime: 'image/heic', bytes: heic() };
    const result: TranscodeResult = {
      renditions: [{ name: 'original.heic', ...still }],
      sized: { avatar: { name: 'avatar.heic', ...still }, card: { name: 'card.heic', ...still } },
      blurred: { name: 'blurred.heic', ...still },
      durationMs: null,
      colourFilterDetected: false,
      width: null,
      height: null,
    };
    const clean = stripRenditions(result)!;
    const all = [...clean.renditions, ...Object.values(clean.sized ?? {}), clean.blurred!];
    expect(all.map((r) => Buffer.from(r.bytes).toString('latin1').includes(IPHONE_GPS))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    const bad = { name: 'card.heic', mime: 'image/heic', bytes: JPEG };
    expect(stripRenditions({ ...result, sized: { card: bad } })).toBeNull();
    expect(stripRenditions({ ...result, blurred: bad })).toBeNull();
    // Other types, and a kind with no sizes or blur, pass through as they are.
    const jpeg = { name: 'original.jpg', mime: 'image/jpeg', bytes: JPEG };
    expect(
      stripRenditions({ ...result, renditions: [jpeg], sized: null, blurred: null }),
    ).toMatchObject({
      renditions: [jpeg],
      sized: null,
      blurred: null,
    });
  });

  test('a voice prompt needs no face check', async () => {
    const member = await newMember();
    const id = await upload(member, 'voice_prompt');
    await runJob(id, providers({ face: 'no_match', durationMs: 4_000 }));
    expect(await asset(id)).toMatchObject({
      status: 'active',
      face_match: 'not_required',
      duration_ms: 4000,
    });
  });

  test('a photo whose blurred rendition is missing or 64 px fails the attempt and stays waiting, nothing stored', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    await expect(runJob(id, providers({ blurred: null }))).rejects.toThrow('no blurred rendition');
    // P-1054: the next attempt waits for its back-off; the test lets it start at once.
    await worker.db.execute(
      sql`UPDATE media_assets SET next_process_at = NULL WHERE id = ${id}::uuid`,
    );
    await expect(
      runJob(
        id,
        providers({ blurred: { name: BLURRED_FILE, mime: 'image/jpeg', bytes: JPEG_64X48 } }),
      ),
    ).rejects.toThrow('64x48, over 32 px');
    const row = await asset(id);
    expect(row.status).toBe('processing');
    expect(row.variants).toEqual({});
    expect(s3.objects.has(`media-variants/${renditionKey(member, id, BLURRED_FILE)}`)).toBe(false);
  });

  test('P-0804: voice_intro, chat_voice and chat_image are processed with no face check, no slot and no blur; an over-long voice intro is rejected', async () => {
    const member = await newMember();
    const intro = await upload(member, 'voice_intro');
    const chatVoice = await upload(member, 'chat_voice');
    const image = await upload(member, 'chat_image');
    await runJob(intro, providers({ face: 'no_match', durationMs: 8_000 }));
    await runJob(chatVoice, providers({ face: 'no_match', durationMs: 45_000 }));
    await runJob(image, providers({ face: 'no_match' }));
    for (const [id, duration] of [
      [intro, 8000],
      [chatVoice, 45000],
      [image, null],
    ] as const) {
      const row = await asset(id);
      expect(row).toMatchObject({
        status: 'active',
        face_match: 'not_required',
        moderation_status: 'approved',
        duration_ms: duration,
        slotted: false,
        cases: null,
      });
      expect(Object.keys(row.variants as object)).toEqual(['review']);
    }
    const long = await upload(member, 'voice_intro');
    await runJob(long, providers({ durationMs: 20_001 }));
    expect(await asset(long)).toMatchObject({ status: 'rejected', duration_ms: null });
    // Not sent again by the poller: none is still pending.
    const sent: string[] = [];
    await pollMediaPipeline({
      database: worker,
      queue: {
        upsert: async (_n: string, data: object) => (
          sent.push((data as { media_id: string }).media_id),
          { jobs: ['job'], updated: 0, inserted: 1 }
        ),
      } as never,
      batchSize: 1000,
    });
    for (const id of [intro, chatVoice, image, long]) expect(sent).not.toContain(id);
  });

  test('P-0804: a chat image moderation rejects is unusable with one flag hit and no restriction; a flagged one opens a media_review case and records no hit', async () => {
    const member = await newMember();
    const hitsOf = async (id: string) =>
      worker.db.execute<{ key: string; action: string; surface: string }>(sql`
        SELECT r.key, h.action_taken::text AS action, h.surface FROM abuse_rule_hits h
          JOIN abuse_rules r ON r.id = h.rule_id WHERE h.subject_ref = ${id}::uuid`);
    const rejected = await upload(member, 'chat_image');
    await runJob(rejected, providers({ moderation: 'rejected' }));
    expect(await asset(rejected)).toMatchObject({ status: 'rejected', cases: null });
    expect((await hitsOf(rejected)).map((row) => ({ ...row }))).toEqual([
      { key: 'chat_image_rejected', action: 'flag', surface: 'message' },
    ]);
    // A repeat run of the settled asset adds nothing.
    await runJob(rejected, providers({ moderation: 'rejected' }));
    expect(await hitsOf(rejected)).toHaveLength(1);
    // One rejection restricts no one (the rule's action is flag, never auto_restrict).
    const [restrictions] = await worker.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM account_restrictions WHERE user_id = ${member}::uuid`);
    expect(restrictions!.n).toBe(0);
    const [rule] = await worker.db.execute<{ action: string; kind: string }>(sql`
      SELECT action::text AS action, kind::text AS kind FROM abuse_rules WHERE key = 'chat_image_rejected'`);
    expect(rule).toEqual({ action: 'flag', kind: 'classifier' });
    // Severe (flagged): handled as a profile photo is, a case for a person, and no hit.
    const flagged = await upload(member, 'chat_image');
    await runJob(flagged, providers({ moderation: 'flagged' }));
    expect(await asset(flagged)).toMatchObject({
      status: 'processing',
      moderation_status: 'flagged',
      cases: ['media_review'],
    });
    expect(await hitsOf(flagged)).toHaveLength(0);
  });

  test('P-0804: the poller sends only kinds media.process handles, so older assets of another kind never starve a batch', async () => {
    const member = await newMember();
    // Three stuck assets of a kind the job does not process, older than the photo: from -infinity.
    for (let i = 0; i < 3; i += 1) {
      await worker.db.execute(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, created_at)
        VALUES (${member}::uuid, 'group_avatar', ${`tmp/${run}/${crypto.randomUUID()}`},
                'image/jpeg', 10, 'processing', '-infinity')`);
    }
    const photo = await upload(member, 'photo', 1);
    // Younger than the avatars, older than any pending media another suite leaves (P-1462: two
    // days ago was not; the pass takes two, oldest first).
    await worker.db.execute(
      sql`UPDATE media_assets SET created_at = '1900-01-01T00:00:00Z' WHERE id = ${photo}::uuid`,
    );
    const sent: string[] = [];
    // Two per pass: without the kind filter the oldest two, both group avatars, would be sent.
    await pollMediaPipeline({
      database: worker,
      queue: {
        upsert: async (_n: string, data: object) => (
          sent.push((data as { media_id: string }).media_id),
          { jobs: ['job'], updated: 0, inserted: 1 }
        ),
      } as never,
      batchSize: 2,
    });
    expect(sent).toContain(photo);
    const [avatars] = await worker.db.execute<{ ids: string[] }>(sql`
      SELECT array_agg(id::text) AS ids FROM media_assets
       WHERE user_id = ${member}::uuid AND kind = 'group_avatar'`);
    for (const id of avatars!.ids) expect(sent).not.toContain(id);
  });

  test('a voice prompt stores no blurred rendition', async () => {
    const member = await newMember();
    const id = await upload(member, 'voice_prompt');
    await runJob(id, providers());
    expect(Object.keys((await asset(id)).variants as object)).toEqual(['review']);
  });

  // P-1053 (TRX-829): the upload is hashed again before the transcoder; a file swapped in
  // quarantine after complete (or an asset with no recorded hash) is refused as an invalid upload.
  test('P-1053: a file replaced in quarantine after complete is refused before the transcoder: deleted, rejected, slot removed', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    const key = `u/${member}/${id}`;
    s3.seed('media-quarantine', key, STRIPPED, 'image/jpeg');
    let transcoded = 0;
    const counting = providers();
    const spy: MediaProviders = {
      ...counting,
      transcoder: {
        process: (input) => {
          transcoded += 1;
          return counting.transcoder.process(input);
        },
      },
    };
    const logger = recordingLogger();
    await createMediaProcess({ storage, providers: () => spy }).handle(
      { media_id: id },
      { database: worker, logger },
    );
    const [labels] = await worker.db.execute<{ labels: unknown }>(
      sql`SELECT moderation_labels AS labels FROM media_assets WHERE id = ${id}::uuid`,
    );
    expect({
      transcoded,
      quarantine: s3.objects.has(`media-quarantine/${key}`),
      variants: [...s3.objects.keys()].filter((k) => k.startsWith(`media-variants/u/${member}/`)),
      asset: await asset(id),
      labels: labels!.labels,
      logged: logger.lines.map((line) => [line.message, line.fields]),
      leaked: JSON.stringify(logger.lines).includes(key),
    }).toMatchObject({
      transcoded: 0,
      quarantine: false,
      variants: [],
      asset: { status: 'rejected', slotted: false, variants: {} },
      labels: HASH_MISMATCH_LABEL,
      // Ids only: never the key or a hash.
      logged: [
        [
          'media refused: not the file that was checked',
          { media_id: id, outcome: 'hash_mismatch' },
        ],
      ],
      leaked: false,
    });
    // A repeat finds nothing waiting.
    await runJob(id, providers());
    expect((await asset(id)).status).toBe('rejected');
  });

  test('P-1053: an asset with no recorded hash is refused, never processed', async () => {
    const member = await newMember();
    const id = await upload(member, 'voice_prompt');
    await worker.db.execute(sql`UPDATE media_assets SET sha256 = NULL WHERE id = ${id}::uuid`);
    await runJob(id, providers());
    expect(await asset(id)).toMatchObject({ status: 'rejected', variants: {} });
  });

  test('without storage settings or the upload, the job fails and leaves the asset waiting', async () => {
    const member = await newMember();
    const id = await upload(member, 'photo');
    const job = createMediaProcess({
      storage: () => ({ ok: false, missing: ['R2_ACCOUNT_ID'] }),
      providers: () => providers(),
    });
    await expect(
      job.handle({ media_id: id }, { database: worker, logger: recordingLogger() }),
    ).rejects.toThrow('R2_ACCOUNT_ID');
    s3.objects.delete(`media-quarantine/u/${member}/${id}`);
    await expect(runJob(id, providers())).rejects.toThrow('not in quarantine');
    expect((await asset(id)).status).toBe('processing');
  });

  describe('evidence (P-0503, TRX-292, GAP-MOD09-61)', () => {
    /** An evidence upload the API has completed: in quarantine, `processing`, no slot. */
    const evidence = async (
      memberId: string,
      seed = true,
      file: { mime: string; bytes: Uint8Array } = { mime: 'image/jpeg', bytes: JPEG },
    ) => {
      const [row] = await worker.db.execute<{ id: string }>(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, sha256)
        VALUES (${memberId}::uuid, 'evidence', ${`tmp/${run}/${crypto.randomUUID()}`},
                ${file.mime}, ${file.bytes.length}, 'processing', decode(${sha256Hex(file.bytes)}, 'hex'))
        RETURNING id::text AS id`);
      const id = row!.id;
      const key = `u/${memberId}/${id}`;
      await worker.db.execute(
        sql`UPDATE media_assets SET storage_key = ${key} WHERE id = ${id}::uuid`,
      );
      if (seed) s3.seed('media-quarantine', key, file.bytes, file.mime);
      return { id, key };
    };

    test('P-1482: an ID photographed as HEIC is kept without its Exif and XMP; one that cannot be read is rejected and deleted', async () => {
      const member = await newMember(false);
      const clean = await evidence(member, true, { mime: 'image/heic', bytes: heic() });
      await runJob(clean.id, providers());
      const kept = s3.objects.get(`media-originals/${clean.key}`);
      const seen = Buffer.from(kept!.body).toString('latin1');
      expect({
        status: (await asset(clean.id)).status,
        quarantine: s3.objects.has(`media-quarantine/${clean.key}`),
        kept: [IPHONE_GPS, ANDROID_GPS, DEVICE].filter((s) => seen.includes(s)),
        length: kept!.body.length,
      }).toEqual({ status: 'active', quarantine: false, kept: [], length: heic().length });

      // JPEG bytes labelled HEIC: no item structure to strip.
      const unreadable = await evidence(member, true, { mime: 'image/heic', bytes: JPEG });
      await runJob(unreadable.id, providers());
      const [labels] = await worker.db.execute<{ labels: unknown }>(
        sql`SELECT moderation_labels AS labels FROM media_assets WHERE id = ${unreadable.id}::uuid`,
      );
      expect({
        original: s3.objects.has(`media-originals/${unreadable.key}`),
        quarantine: s3.objects.has(`media-quarantine/${unreadable.key}`),
        status: (await asset(unreadable.id)).status,
        moderation: (await asset(unreadable.id)).moderation_status,
        labels: labels!.labels,
      }).toMatchObject({
        original: false,
        quarantine: false,
        status: 'rejected',
        moderation: 'rejected',
        labels: UNREADABLE_CONTAINER_LABEL,
      });
      // A repeat finds nothing waiting.
      await runJob(unreadable.id, providers());
      expect((await asset(unreadable.id)).status).toBe('rejected');
    });

    test('P-1055: a PDF that acts on open is rejected and its raw upload deleted; a plain one is kept', async () => {
      const member = await newMember(false);
      const pdf = (catalog: string) => ({
        mime: 'application/pdf',
        bytes: new TextEncoder().encode(
          `%PDF-1.7\n1 0 obj << /Type /Catalog ${catalog} >> endobj\n%%EOF\n`,
        ),
      });
      const acting = await evidence(member, true, pdf('/OpenAction 2 0 R'));
      await runJob(acting.id, providers());
      expect({
        original: s3.objects.has(`media-originals/${acting.key}`),
        quarantine: s3.objects.has(`media-quarantine/${acting.key}`),
        status: (await asset(acting.id)).status,
        moderation: (await asset(acting.id)).moderation_status,
      }).toEqual({
        original: false,
        quarantine: false,
        status: 'rejected',
        moderation: 'rejected',
      });
      const plain = await evidence(member, true, pdf(''));
      await runJob(plain.id, providers());
      expect((await asset(plain.id)).status).toBe('active');
      expect(s3.objects.has(`media-originals/${plain.key}`)).toBe(true);
    });

    test('merge of #1024 and #1031: the recorded hash is checked before the document, so a replaced file is a hash mismatch, never examined', async () => {
      const member = await newMember(false);
      const pdf = (catalog: string) => ({
        mime: 'application/pdf',
        bytes: new TextEncoder().encode(
          `%PDF-1.7\n1 0 obj << /Type /Catalog ${catalog} >> endobj\n%%EOF\n`,
        ),
      });
      // `complete` recorded a plain PDF's hash; an acting one is put in its place afterwards.
      const { id, key } = await evidence(member, true, pdf(''));
      const acting = pdf('/OpenAction 2 0 R');
      s3.seed('media-quarantine', key, acting.bytes, acting.mime);
      const logger = recordingLogger();
      await createMediaProcess({ storage, providers: () => providers() }).handle(
        { media_id: id },
        { database: worker, logger },
      );
      const processed = logger.lines.find((line) => line.message === 'media processed');
      expect(processed?.fields).toMatchObject({ media_id: id, outcome: 'hash_mismatch' });
      expect(processed?.fields).not.toHaveProperty('problem');
      expect((await asset(id)).status).toBe('rejected');
      expect(s3.objects.has(`media-originals/${key}`)).toBe(false);
    });

    test('P-1055 (review of #1024): with an evidence token, evidence is read and written only through the evidence targets', async () => {
      const member = await newMember(false);
      const { id, key } = await evidence(member, false);
      // The upload sits where the evidence token reads it; the media buckets hold nothing of it.
      s3.seed('evidence-quarantine', key, JPEG, 'image/jpeg');
      const withEvidence = (): MediaStorage => {
        const base = storage();
        if (!base.ok) throw new Error('expected storage');
        return {
          ...base,
          evidence: {
            quarantine: target('evidence-quarantine'),
            originals: target('evidence-originals'),
          },
        };
      };
      await createMediaProcess({ storage: withEvidence, providers: () => providers() }).handle(
        { media_id: id },
        { database: worker, logger: recordingLogger() },
      );
      expect({
        evidenceOriginal: s3.objects.get(`evidence-originals/${key}`)?.body,
        evidenceRaw: s3.objects.has(`evidence-quarantine/${key}`),
        mediaOriginal: s3.objects.has(`media-originals/${key}`),
        mediaRaw: s3.objects.has(`media-quarantine/${key}`),
        status: (await asset(id)).status,
      }).toEqual({
        evidenceOriginal: STRIPPED,
        evidenceRaw: false,
        mediaOriginal: false,
        mediaRaw: false,
        status: 'active',
      });
    });

    test('the clean copy goes to originals at its key, the raw upload is deleted, the asset is active', async () => {
      const member = await newMember(false);
      const { id, key } = await evidence(member);
      await runJob(id, providers({ moderation: 'rejected' }));
      expect({
        original: s3.objects.get(`media-originals/${key}`)?.body,
        quarantine: s3.objects.has(`media-quarantine/${key}`),
        renditions: [...s3.objects.keys()].filter((k) =>
          k.startsWith(`media-variants/u/${member}/`),
        ),
        asset: await asset(id),
      }).toEqual({
        original: STRIPPED,
        quarantine: false,
        renditions: [],
        asset: {
          status: 'active',
          face_match: 'not_required',
          moderation_status: 'pending',
          duration_ms: null,
          variants: {},
          hidden_reason: null,
          slotted: false,
          cases: null,
        },
      });
    });

    test('a retry after the raw upload went only finishes the status change; a repeat changes nothing', async () => {
      const member = await newMember(false);
      const { id, key } = await evidence(member, false);
      s3.seed('media-originals', key, STRIPPED, 'image/jpeg');
      await runJob(id, providers());
      await runJob(id, providers());
      expect({
        status: (await asset(id)).status,
        original: s3.objects.get(`media-originals/${key}`)?.body,
      }).toEqual({ status: 'active', original: STRIPPED });
    });

    test('P-1053: an ID replaced in quarantine after complete is refused: never cleaned into originals', async () => {
      const member = await newMember(false);
      const { id, key } = await evidence(member);
      s3.seed('media-quarantine', key, STRIPPED, 'image/jpeg');
      await runJob(id, providers());
      expect({
        original: s3.objects.has(`media-originals/${key}`),
        quarantine: s3.objects.has(`media-quarantine/${key}`),
        status: (await asset(id)).status,
      }).toEqual({ original: false, quarantine: false, status: 'rejected' });
    });

    test('in neither quarantine nor originals: the job fails and the asset keeps waiting', async () => {
      const member = await newMember(false);
      const { id } = await evidence(member, false);
      const failed = await runJob(id, providers()).then(
        () => 'ok',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      expect({ failed, status: (await asset(id)).status }).toEqual({
        failed: 'the upload is in neither quarantine nor originals',
        status: 'processing',
      });
    });
  });

  // P-1054 (TRX-830): the raw upload, the purge schedule, the attempt cap and the length check.
  describe('media lifecycle (P-1054)', () => {
    const lifecycle = async (id: string) => {
      const [row] = await worker.db.execute<Record<string, unknown>>(sql`
        SELECT status::text AS status, raw_deleted_at IS NOT NULL AS raw_deleted, purge_reason,
               round(extract(epoch FROM purge_after - now()) / 86400)::int AS purge_in_days,
               process_attempts, next_process_at > now() AS backing_off, process_error,
               EXISTS (SELECT 1 FROM profile_media WHERE media_id = a.id) AS slotted
          FROM media_assets a WHERE id = ${id}::uuid`);
      return row!;
    };
    const quarantined = (member: string, id: string) =>
      s3.objects.has(`media-quarantine/u/${member}/${id}`);

    test('the raw upload leaves quarantine once the asset settles (active, rejected, waiting for review)', async () => {
      const member = await newMember();
      const active = await upload(member, 'photo', 1);
      const rejected = await upload(member, 'photo', 2);
      const waiting = await upload(member, 'photo', 3);
      await runJob(active, providers());
      await runJob(rejected, providers({ moderation: 'rejected' }));
      await runJob(waiting, providers({ moderation: 'flagged' }));
      for (const id of [active, rejected, waiting]) {
        expect(quarantined(member, id)).toBe(false);
        expect((await lifecycle(id)).raw_deleted).toBe(true);
      }
      // The renditions stay: only the raw upload, EXIF and all, goes.
      expect(s3.objects.has(`media-variants/${renditionKey(member, active, 'original.jpg')}`)).toBe(
        true,
      );
    });

    test('a member under a legal hold keeps the raw upload', async () => {
      const member = await newMember();
      const id = await upload(member, 'photo');
      const [admin] = await worker.db.execute<{ id: string }>(sql`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        VALUES (${`media.${run}.hold@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
        RETURNING id::text AS id`);
      try {
        await worker.db.execute(sql`
          INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
          VALUES ('user', ${member}::uuid, 'Synthetic hold', ${admin!.id}::uuid,
                  now() + interval '30 days', 'pending_approval')`);
        await runJob(id, providers());
        expect(await lifecycle(id)).toMatchObject({ status: 'active', raw_deleted: false });
        expect(quarantined(member, id)).toBe(true);
      } finally {
        await worker.db.execute(sql`DELETE FROM legal_holds WHERE scope_id = ${member}::uuid`);
        await worker.db.execute(sql`DELETE FROM admin_users WHERE id = ${admin!.id}::uuid`);
      }
    });

    test('a rejection and a face that does not match are scheduled for the purge; an active asset is not', async () => {
      const member = await newMember();
      const rejected = await upload(member, 'photo', 1);
      const unmatched = await upload(member, 'photo', 2);
      const active = await upload(member, 'photo', 3);
      await runJob(rejected, providers({ moderation: 'rejected' }));
      await runJob(unmatched, providers({ face: 'no_match' }));
      await runJob(active, providers());
      expect(await lifecycle(rejected)).toMatchObject({
        purge_reason: 'pipeline_rejected',
        purge_in_days: 180,
      });
      expect(await lifecycle(unmatched)).toMatchObject({
        status: 'processing',
        purge_reason: 'face_no_match',
        purge_in_days: 30,
      });
      expect(await lifecycle(active)).toMatchObject({ purge_reason: null, purge_in_days: null });
    });

    test('a failing asset is retried with backoff and ends failed after max_attempts, alerting once', async () => {
      const member = await newMember();
      const id = await upload(member, 'photo');
      const alerts: unknown[] = [];
      const notifier = () => ({
        jobFailed: async (failure: unknown) => {
          alerts.push(failure);
          return { notified: 1 };
        },
      });
      let calls = 0;
      const broken: MediaProviders = {
        ...providers(),
        transcoder: {
          process: async () => {
            calls += 1;
            throw new Error('transcoder down');
          },
        },
      };
      const job = createMediaProcess({ storage, providers: () => broken, notifier });
      const attempt = () =>
        job.handle({ media_id: id }, { database: worker, logger: recordingLogger() });
      const sent = async () => {
        const ids: string[] = [];
        await pollMediaPipeline({
          database: worker,
          queue: {
            upsert: async (_n: string, data: object) => (
              ids.push((data as { media_id: string }).media_id),
              { jobs: ['job'], updated: 0, inserted: 1 }
            ),
          } as never,
          batchSize: 1000,
        });
        return ids.includes(id);
      };
      const due = () =>
        worker.db.execute(
          sql`UPDATE media_assets SET next_process_at = now() - interval '1 second' WHERE id = ${id}::uuid`,
        );

      await expect(attempt()).rejects.toThrow('transcoder down');
      expect(await lifecycle(id)).toMatchObject({
        status: 'processing',
        process_attempts: 1,
        backing_off: true,
        process_error: 'process_failed',
      });
      // Inside the wait: a queue retry does nothing and the poller does not send it.
      await attempt();
      expect(calls).toBe(1);
      expect(await sent()).toBe(false);
      await due();
      expect(await sent()).toBe(true);
      await expect(attempt()).rejects.toThrow('transcoder down');
      expect((await lifecycle(id)).process_attempts).toBe(2);
      await due();
      // The third and last attempt gives up: failed, kept in its slot, purged later, one alert.
      await attempt();
      expect(calls).toBe(3);
      expect(await lifecycle(id)).toMatchObject({
        status: 'failed',
        process_attempts: 3,
        process_error: 'process_failed',
        purge_reason: 'pipeline_failed',
        purge_in_days: 30,
        slotted: true,
        // A failed upload keeps its raw file until its purge.
        raw_deleted: false,
      });
      expect(alerts).toEqual([
        { job: 'media.process', jobId: expect.stringContaining(`${id}@`), reason: 'run_failed' },
      ]);
      expect(await sent()).toBe(false);
      await attempt();
      expect({ calls, alerts: alerts.length }).toEqual({ calls: 3, alerts: 1 });
    });

    test('a timed kind without a measured length is rejected in production (duration_unknown) and passes elsewhere with a warning', async () => {
      const member = await newMember();
      const inProduction = await upload(member, 'voice_prompt');
      await createMediaProcess({
        storage,
        providers: () => providers({ durationMs: null }),
        appEnv: 'production',
      }).handle({ media_id: inProduction }, { database: worker, logger: recordingLogger() });
      expect(await asset(inProduction)).toMatchObject({ status: 'rejected', duration_ms: null });
      const elsewhere = await upload(member, 'clip');
      const logger = recordingLogger();
      await createMediaProcess({
        storage,
        providers: () => providers({ durationMs: null }),
        appEnv: 'staging',
      }).handle({ media_id: elsewhere }, { database: worker, logger });
      expect(await asset(elsewhere)).toMatchObject({ status: 'active', duration_ms: null });
      expect(logger.lines).toContainEqual({
        level: 'warn',
        message: 'media length not measured: passed outside production',
        fields: { media_id: elsewhere, kind: 'clip' },
      });
    });
  });
});

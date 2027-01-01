import { describe, expect, test } from 'bun:test';
import {
  ADMIN_URL_MAX_SECONDS,
  BLURRED_RENDITIONS,
  createVariantSigner,
  DEFAULT_VARIANT_URL_SECONDS,
  signEach,
  signedPhoto,
  signPhotoVariants,
  urlSeconds,
  VARIANT_URL_SETTINGS,
  variantKeyOf,
} from './infrastructure/variant-signer';

// Signed GETs of processed renditions (P-0407, TRX-219; GAP-MOD05-14).

const USER = '0190a8a4-0000-7000-8000-000000000001';
const MEDIA = '0190a8a4-0000-7000-8000-0000000000aa';
const review = { key: `u/${USER}/${MEDIA}/original.jpg`, mime: 'image/jpeg' };

const recordingStorage = () => {
  const calls: { bucket: string; key: string; seconds?: number; type?: string }[] = [];
  return {
    calls,
    storage: {
      presignDownload: (
        ref: { bucket: string; key: string },
        options: { expiresInSeconds?: number; responseContentType?: string } = {},
      ) => {
        calls.push({
          bucket: ref.bucket,
          key: ref.key,
          seconds: options.expiresInSeconds,
          type: options.responseContentType,
        });
        return {
          url: `https://store.test/${ref.bucket}/${ref.key}`,
          expiresAt: new Date('2026-12-12T10:05:00Z'),
        };
      },
    },
  };
};

describe('variantKeyOf: only this member’s renditions in the variants layout', () => {
  test('accepts the layout media.process writes', () => {
    expect(variantKeyOf(review, USER, MEDIA)).toEqual(review);
  });

  test('refuses another member’s or another media’s key, a foreign layout and a bad type', () => {
    const other = '0190a8a4-0000-7000-8000-000000000002';
    expect(variantKeyOf({ ...review, key: `u/${other}/${MEDIA}/a.jpg` }, USER, MEDIA)).toBeNull();
    expect(variantKeyOf({ ...review, key: `u/${USER}/${other}/a.jpg` }, USER, MEDIA)).toBeNull();
    // A quarantine upload key, a traversal and a missing key are never signed.
    expect(variantKeyOf({ ...review, key: `quarantine/${USER}/a.jpg` }, USER, MEDIA)).toBeNull();
    expect(variantKeyOf({ ...review, key: `u/${USER}/${MEDIA}/../x` }, USER, MEDIA)).toBeNull();
    expect(variantKeyOf({ mime: 'image/jpeg' }, USER, MEDIA)).toBeNull();
    expect(variantKeyOf({ ...review, mime: 'text/html' }, USER, MEDIA)).toBeNull();
    expect(variantKeyOf(null, USER, MEDIA)).toBeNull();
  });
});

describe('urlSeconds: the key, the console cap', () => {
  test('the key for members, at most 300 for the console; the seed when malformed', () => {
    expect(urlSeconds(900, 'member')).toBe(900);
    expect(urlSeconds(900, 'admin')).toBe(ADMIN_URL_MAX_SECONDS);
    expect(urlSeconds(120, 'admin')).toBe(120);
    expect(urlSeconds(10, 'member')).toBe(300);
    expect(urlSeconds('x', 'member')).toBe(300);
    expect(urlSeconds(7200, 'member')).toBe(300);
  });
});

describe('createVariantSigner', () => {
  test('signs the first preferred rendition in the variants bucket with its type pinned', async () => {
    const { calls, storage } = recordingStorage();
    const signer = createVariantSigner({ storage, ttlSeconds: () => Promise.resolve(600) });
    const signed = await signer.sign({
      variants: { avif_640: { key: `u/${USER}/${MEDIA}/a.avif`, mime: 'image/avif' }, review },
      userId: USER,
      mediaId: MEDIA,
      audience: 'member',
      prefer: ['avif_640', 'review'],
    });
    expect(signed).toEqual({
      url: `https://store.test/variants/u/${USER}/${MEDIA}/a.avif`,
      mime_type: 'image/avif',
      expires_at: '2026-12-12T10:05:00.000Z',
    });
    expect(calls).toEqual([
      { bucket: 'variants', key: `u/${USER}/${MEDIA}/a.avif`, seconds: 600, type: 'image/avif' },
    ]);
  });

  test('the blurred rendition only: signed when there, null (never the sharp review) when not', async () => {
    const { calls, storage } = recordingStorage();
    const signer = createVariantSigner({ storage, ttlSeconds: () => Promise.resolve(600) });
    const blurred = { key: `u/${USER}/${MEDIA}/blurred.jpg`, mime: 'image/jpeg' };
    const input = {
      userId: USER,
      mediaId: MEDIA,
      audience: 'member' as const,
      prefer: BLURRED_RENDITIONS,
    };
    expect(await signer.sign({ ...input, variants: { review, blurred } })).toMatchObject({
      url: `https://store.test/variants/u/${USER}/${MEDIA}/blurred.jpg`,
    });
    expect(await signer.sign({ ...input, variants: { review } })).toBeNull();
    expect(calls.map((call) => call.key)).toEqual([`u/${USER}/${MEDIA}/blurred.jpg`]);
  });

  test('a member link lives as long as the key says, beyond the console cap', async () => {
    const { calls, storage } = recordingStorage();
    const signer = createVariantSigner({ storage, ttlSeconds: () => Promise.resolve(600) });
    await signer.sign({ variants: { review }, userId: USER, mediaId: MEDIA, audience: 'member' });
    expect(calls[0]?.seconds).toBe(600);
  });

  test('the console gets at most 300 seconds; nothing processed or nothing valid is null', async () => {
    const { calls, storage } = recordingStorage();
    const signer = createVariantSigner({ storage, ttlSeconds: () => Promise.resolve(3600) });
    await signer.sign({ variants: { review }, userId: USER, mediaId: MEDIA, audience: 'admin' });
    expect(calls[0]?.seconds).toBe(300);
    for (const variants of [
      {},
      null,
      'x',
      { review: { key: 'quarantine/x', mime: 'image/jpeg' } },
    ]) {
      expect(
        await signer.sign({ variants, userId: USER, mediaId: MEDIA, audience: 'member' }),
      ).toBeNull();
    }
    expect(calls).toHaveLength(1);
  });
});

describe('named photo sizes (P-1106, TRX-880)', () => {
  const sized = (name: string, mime = 'image/webp') => ({
    key: `u/${USER}/${MEDIA}/${name}`,
    mime,
  });
  const input = { userId: USER, mediaId: MEDIA, audience: 'member' as const };

  test('signs the named variant only, null when the asset has no such size, unchanged without one', async () => {
    const { calls, storage } = recordingStorage();
    const signer = createVariantSigner({ storage, ttlSeconds: () => Promise.resolve(600) });
    const variants = {
      review,
      avatar: sized('avatar.webp'),
      card: sized('card.avif', 'image/avif'),
    };
    expect(await signer.sign({ ...input, variants, variant: 'avatar' })).toMatchObject({
      url: `https://store.test/variants/u/${USER}/${MEDIA}/avatar.webp`,
      mime_type: 'image/webp',
    });
    expect(await signer.sign({ ...input, variants, variant: 'card' })).toMatchObject({
      url: `https://store.test/variants/u/${USER}/${MEDIA}/card.avif`,
      mime_type: 'image/avif',
    });
    // No `full`: null, never the review rendition in its place; a prefer list is ignored.
    expect(
      await signer.sign({ ...input, variants, variant: 'full', prefer: ['review'] }),
    ).toBeNull();
    // A photo processed before the sizes existed.
    expect(await signer.sign({ ...input, variants: { review }, variant: 'avatar' })).toBeNull();
    // A size that is not this member's rendition is refused as any other entry.
    expect(
      await signer.sign({
        ...input,
        variants: { avatar: { key: 'quarantine/x', mime: 'image/webp' } },
        variant: 'avatar',
      }),
    ).toBeNull();
    // Without a variant: the review rendition, as before.
    expect(await signer.sign({ ...input, variants })).toMatchObject({
      url: `https://store.test/variants/u/${USER}/${MEDIA}/original.jpg`,
    });
    expect(calls.map((call) => call.key)).toEqual([
      `u/${USER}/${MEDIA}/avatar.webp`,
      `u/${USER}/${MEDIA}/card.avif`,
      `u/${USER}/${MEDIA}/original.jpg`,
    ]);
  });

  test('signedPhoto: the main URL with its media id and sizes; all null without a photo or a signable main', async () => {
    const asked: (string | undefined)[] = [];
    const each = (variant?: 'avatar' | 'card' | 'full') => {
      asked.push(variant);
      return Promise.resolve(variant === 'card' ? null : `https://x.test/${variant ?? 'main'}`);
    };
    const sign = (mediaId: string) => {
      expect(mediaId).toBe(MEDIA);
      return signEach(each);
    };
    expect(await signedPhoto(MEDIA, sign)).toEqual({
      url: 'https://x.test/main',
      mediaId: MEDIA,
      variants: { avatar: 'https://x.test/avatar', card: null, full: 'https://x.test/full' },
    });
    expect(asked).toEqual([undefined, 'avatar', 'card', 'full']);
    asked.length = 0;
    expect(await signedPhoto(null, sign)).toEqual({ url: null, mediaId: null, variants: null });
    expect(asked).toEqual([]);
    expect(await signedPhoto(MEDIA, () => Promise.resolve(null))).toEqual({
      url: null,
      mediaId: null,
      variants: null,
    });
    // signEach: nothing more is asked once the main does not sign.
    asked.length = 0;
    expect(await signEach((variant) => (asked.push(variant), Promise.resolve(null)))).toBeNull();
    expect(asked).toEqual([undefined]);
    expect(await signPhotoVariants(() => Promise.resolve(null))).toEqual({
      avatar: null,
      card: null,
      full: null,
    });
  });
});

// P-1396 (TRX-1171): the link life is a live setting, read from memory when signing; its bounds
// are urlSeconds' own, so the snapshot and the signer agree on every value.
describe('the link life as a live setting', () => {
  test("the spec keeps urlSeconds' bounds and the seeded fallback", () => {
    const spec = VARIANT_URL_SETTINGS['media.variant_url_ttl_seconds'];
    expect(spec).toEqual({ fallback: DEFAULT_VARIANT_URL_SECONDS, min: 60, max: 3600 });
    expect(urlSeconds(spec.min, 'member')).toBe(60);
    expect(urlSeconds(spec.max, 'member')).toBe(3600);
    expect(urlSeconds(spec.min - 1, 'member')).toBe(DEFAULT_VARIANT_URL_SECONDS);
  });
});

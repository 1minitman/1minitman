import { describe, expect, test } from 'bun:test';
import {
  ADMIN_URL_MAX_SECONDS,
  BLURRED_RENDITIONS,
  createVariantSigner,
  urlSeconds,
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

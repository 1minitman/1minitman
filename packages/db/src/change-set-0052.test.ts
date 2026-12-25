import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0052_media_upload_limits.sql (MOD-04-API-04, TRX-204, GAP-MOD04-10): the three
// upload limits `POST /v1/media/upload-url` reads, with their types, flags and ranges, and values
// that the schema accepts (every media type fits the `media_assets.mime_type` CHECK and no size
// is above `media_assets.bytes <= 104857600`). The API's use of them is proven in apps/api.
// The bounds, unit and group are the console's columns (0095): the seeds are read as the admin API.
const urls = { admin: process.env.ADMIN_DATABASE_URL };
const ready = databaseReady(urls);
const admin = postgres(urls.admin ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await admin.end();
});

const KINDS = ['photo', 'clip', 'voice_prompt'];
/** The `media_assets.mime_type` CHECK [SQL]. */
const MIME_CHECK = /^(image|video|audio)\/[a-z0-9.+-]+$/;

describe.skipIf(!ready)('migration 0052: media upload limits', () => {
  test('the three keys, as seeded', async () => {
    const rows = await admin<Record<string, unknown>[]>`
      SELECT key, value_type, is_public, min_value::float8 AS min, max_value::float8 AS max, unit,
             group_key FROM remote_config WHERE key LIKE 'media.upload.%' ORDER BY key`;
    expect([...rows]).toEqual([
      // 0290 (P-1008, TRX-784) adds the abandon margin to the prefix.
      {
        key: 'media.upload.abandon_margin_hours',
        value_type: 'int',
        is_public: false,
        min: 1,
        max: 168,
        unit: 'hours',
        group_key: 'presence',
      },
      {
        key: 'media.upload.max_bytes',
        value_type: 'json',
        is_public: true,
        min: null,
        max: null,
        unit: 'bytes',
        group_key: 'presence',
      },
      {
        key: 'media.upload.mime_types',
        value_type: 'json',
        is_public: true,
        min: null,
        max: null,
        unit: null,
        group_key: 'presence',
      },
      {
        key: 'media.upload.url_ttl_seconds',
        value_type: 'int',
        is_public: false,
        min: 60,
        max: 3600,
        unit: 'seconds',
        group_key: 'presence',
      },
    ]);
  });

  test('each upload kind has a list of types the schema accepts and a size within its ceiling', async () => {
    const [row] = await admin<{ types: Record<string, string[]>; sizes: Record<string, number> }[]>`
      SELECT (SELECT value FROM remote_config WHERE key = 'media.upload.mime_types') AS types,
             (SELECT value FROM remote_config WHERE key = 'media.upload.max_bytes') AS sizes`;
    // 0052's own kinds; a later migration may add another (0111: `evidence`, proved in its own
    // test, which may also be a PDF).
    expect(Object.keys(row!.types)).toEqual(expect.arrayContaining([...KINDS]));
    expect(Object.keys(row!.sizes)).toEqual(expect.arrayContaining([...KINDS]));
    for (const kind of KINDS) {
      expect(row!.types[kind]!.length).toBeGreaterThan(0);
      for (const type of row!.types[kind]!) expect(type).toMatch(MIME_CHECK);
      expect(Number.isInteger(row!.sizes[kind])).toBe(true);
      expect(row!.sizes[kind]!).toBeGreaterThan(0);
      expect(row!.sizes[kind]!).toBeLessThanOrEqual(104_857_600);
    }
    expect(Object.fromEntries(KINDS.map((kind) => [kind, row!.sizes[kind]]))).toEqual({
      photo: 15_728_640,
      clip: 104_857_600,
      voice_prompt: 2_097_152,
    });
  });
});

import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0281_storage_link_and_timeout_keys.sql (P-0993, TRX-768; GAP-MOD00-38 (b) and
// (c)): the storage port's download-link life and call timeout, server-only and bounded, at the
// values the code used as constants. `storage.upload_url_seconds` is superseded by the per-purpose
// upload keys and is not seeded.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0281 · storage link and timeout keys (P-0993)', () => {
  test('storage.download_url_seconds 300 (60 to 300) and vendors.r2.timeout_ms 5000 (1000 to 30000), not public', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key
        FROM remote_config
       WHERE key IN ('storage.download_url_seconds', 'vendors.r2.timeout_ms')
       ORDER BY key`;
    expect([...rows]).toEqual([
      {
        key: 'storage.download_url_seconds',
        value: 300,
        value_type: 'int',
        is_public: false,
        min: 60,
        max: 300,
        unit: 'seconds',
        group_key: 'platform',
      },
      {
        key: 'vendors.r2.timeout_ms',
        value: 5000,
        value_type: 'int',
        is_public: false,
        min: 1000,
        max: 30000,
        unit: 'ms',
        // 0293 (P-1005) moved it to group 'vendors'.
        group_key: 'vendors',
      },
    ]);
  });

  test('the generic upload key is not seeded: each upload caller has its own', async () => {
    const rows = await owner<{ key: string }[]>`
      SELECT key FROM remote_config
       WHERE key IN ('storage.upload_url_seconds', 'media.upload.url_ttl_seconds',
                     'web_uploads.url_ttl_seconds')
       ORDER BY key`;
    expect(rows.map((r) => r.key)).toEqual([
      'media.upload.url_ttl_seconds',
      'web_uploads.url_ttl_seconds',
    ]);
  });
});

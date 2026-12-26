import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0297_redis_timeout_keys.sql (P-1006, TRX-782; GAP-STD16-02): the Redis command
// and publish timeouts, server-only, bounded and in the group `vendors`, at the values the code
// used as constants.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0297 · Redis timeout keys (P-1006)', () => {
  test('vendors.redis.command_timeout_ms 100 (20 to 5000) and publish_timeout_ms 1000 (100 to 10000), not public', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key, source_ref
        FROM remote_config
       WHERE key IN ('vendors.redis.command_timeout_ms', 'vendors.redis.publish_timeout_ms')
       ORDER BY key`;
    expect([...rows]).toEqual([
      {
        key: 'vendors.redis.command_timeout_ms',
        value: 100,
        value_type: 'int',
        is_public: false,
        min: 20,
        max: 5000,
        unit: 'ms',
        group_key: 'vendors',
        source_ref: 'TRX-782',
      },
      {
        key: 'vendors.redis.publish_timeout_ms',
        value: 1000,
        value_type: 'int',
        is_public: false,
        min: 100,
        max: 10000,
        unit: 'ms',
        group_key: 'vendors',
        source_ref: 'TRX-782',
      },
    ]);
  });
});

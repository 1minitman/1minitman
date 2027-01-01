import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0374_pool_threshold_and_realtime_poll.sql (P-1408, TRX-1183; GAP-MOD04-05's P3
// threshold and GAP-MOD08-60, settled by TRX-052): the two values the member app hard-coded are
// public keys at its values (10 and 15), with the bounds the app checks, and a second run leaves an
// edited row as the admin left it. GAP-MOD00-05's mobile half is not seeded (ruling N3). Writes
// run as the owner inside a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0374_pool_threshold_and_realtime_poll.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

describe.skipIf(!ready)('migration 0374: pool threshold and realtime poll', () => {
  test('both keys are seeded at the app values, public, with bounds, units and groups', async () => {
    const rows = (
      await owner<
        {
          key: string;
          value: unknown;
          value_type: string;
          is_public: boolean;
          min: number | null;
          max: number | null;
          unit: string | null;
          group_key: string;
        }[]
      >`
        SELECT key, value, value_type::text AS value_type, is_public,
               min_value::float8 AS min, max_value::float8 AS max, unit, group_key
          FROM remote_config
         WHERE key IN ('preferences.pool_low_threshold', 'realtime.poll_seconds')
         ORDER BY key`
    ).map((row) => ({ ...row }));
    expect(rows).toEqual([
      {
        key: 'preferences.pool_low_threshold',
        value: 10,
        value_type: 'int',
        is_public: true,
        min: 1,
        max: 100,
        unit: 'matches',
        group_key: 'discovery',
      },
      {
        key: 'realtime.poll_seconds',
        value: 15,
        value_type: 'int',
        is_public: true,
        min: 5,
        max: 120,
        unit: 'seconds',
        group_key: 'realtime',
      },
    ]);
  });

  test('the mobile half of GAP-MOD00-05 is not seeded (no offline card cache, ruling N3)', async () => {
    const [row] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM remote_config WHERE key = 'offline.cached_specs_max'`;
    expect(row?.n).toBe(0);
  });

  test('a second run keeps an edited value (ON CONFLICT DO NOTHING)', async () => {
    const values = await owner
      .begin(async (tx) => {
        await tx`UPDATE remote_config SET value = '40'::jsonb WHERE key = 'realtime.poll_seconds'`;
        await tx.unsafe(MIGRATION);
        const read = await tx<{ value: unknown }[]>`
          SELECT value FROM remote_config WHERE key = 'realtime.poll_seconds'`;
        throw Object.assign(new Rollback(), { values: read.map((row) => row.value) });
      })
      .catch((error: unknown) => {
        if (error instanceof Rollback) return (error as Rollback & { values: unknown[] }).values;
        throw error;
      });
    expect(values).toEqual([40]);
  });
});

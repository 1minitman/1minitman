import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0117_plans_cache_max_age.sql (MOD-10-API-01, P-0506; TRX-297): the plans
// read's cache life is a remote config row an admin manages, seeded at the coordinator's 300.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0117: the plans cache life', () => {
  test('plans.cache_max_age_seconds is 300 seconds, bounded 0..86400, billing, not public', async () => {
    const [row] = await owner<
      {
        value: unknown;
        value_type: string;
        is_public: boolean;
        min_value: string | null;
        max_value: string | null;
        unit: string | null;
        group_key: string | null;
        source_ref: string | null;
      }[]
    >`
      SELECT value, value_type, is_public, min_value::text AS min_value,
             max_value::text AS max_value, unit, group_key, source_ref
        FROM remote_config WHERE key = 'plans.cache_max_age_seconds'`;
    expect(row).toMatchObject({
      value: 300,
      value_type: 'int',
      is_public: false,
      unit: 'seconds',
      group_key: 'billing',
      source_ref: 'TRX-297',
    });
    expect(Number(row!.min_value)).toBe(0);
    expect(Number(row!.max_value)).toBe(86400);
  });
});

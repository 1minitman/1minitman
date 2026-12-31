import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { OVERVIEW_RANGES_DAYS, overviewRangesDays } from './analytics-cells';
import { createDatabase } from './client';
import { databaseReady } from './test-env';

// Proves migration 0359_console_zone_and_overview_ranges.sql (P-1348, TRX-1123; GAP-MOD00-05's
// admin half and GAP-MOD18-05's last key, settled by TRX-052): the console's display zone and the
// overview's ranges are admin-managed keys at the spec's values, non-public, and the overview read
// keeps only whole days within rule 15's 90-day bound. Writes run as the owner and are rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

describe.skipIf(!ready)('migration 0359: console zone and overview ranges', () => {
  test('both keys are seeded at the spec values, non-public, in their groups', async () => {
    const rows = (
      await owner<
        { key: string; value: unknown; value_type: string; is_public: boolean; group_key: string }[]
      >`
        SELECT key, value, value_type::text AS value_type, is_public, group_key
          FROM remote_config
         WHERE key IN ('admin.display_timezone', 'analytics.overview_ranges_days')
         ORDER BY key`
    ).map((row) => ({ ...row }));
    expect(rows).toEqual([
      {
        key: 'admin.display_timezone',
        value: 'Africa/Lagos',
        value_type: 'string',
        is_public: false,
        group_key: 'admin',
      },
      {
        key: 'analytics.overview_ranges_days',
        value: [1, 7, 30, 90],
        value_type: 'json',
        is_public: false,
        group_key: 'analytics',
      },
    ]);
  });

  test('the overview ranges read: the seeded list; whole days within 90, once each, in order; none valid reads as the spec', async () => {
    const database = createDatabase({
      url: urls.owner ?? '',
      surface: 'worker',
      appEnv: 'local',
      max: 1,
    });
    try {
      const read = (value: string) =>
        database.db
          .transaction(async (tx) => {
            // A json literal as the console would store it.
            await tx.execute(sql`
              UPDATE remote_config SET value = ${value}::jsonb
               WHERE key = 'analytics.overview_ranges_days'`);
            const days = await overviewRangesDays(tx);
            throw Object.assign(new Rollback(), { days });
          })
          .catch((error: unknown) => {
            if (error instanceof Rollback) return (error as Rollback & { days: number[] }).days;
            throw error;
          });
      expect(await read('[1, 7, 30, 90]')).toEqual([1, 7, 30, 90]);
      expect(await read('[30, 7, 7, 0, 91, 1.5, "14", 90]')).toEqual([7, 30, 90]);
      expect(await read('[]')).toEqual([...OVERVIEW_RANGES_DAYS]);
      expect(await read('"not a list"')).toEqual([...OVERVIEW_RANGES_DAYS]);
    } finally {
      await database.close();
    }
  });
});

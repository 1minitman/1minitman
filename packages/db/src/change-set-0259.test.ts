import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0259_cms_retention_jobs.sql (P-0858, TRX-632): the three MOD-15 jobs' cron and
// the two retention lengths, server-only and bounded (the future-roles value is proposed:
// GAP-MOD15-29).

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0259 · MOD-15 retention jobs (P-0858)', () => {
  test('cron: stories.withdraw every 15 minutes, careers.close hourly, applications.purge daily at 02:30', async () => {
    const rows = await owner<{ name: string; cron: string; destructive: boolean; now: boolean }[]>`
      SELECT name, cron, is_destructive AS destructive, run_now_allowed AS now FROM worker_jobs
       WHERE name IN ('stories.withdraw', 'careers.close', 'applications.purge') ORDER BY name`;
    expect([...rows]).toEqual([
      { name: 'applications.purge', cron: '30 2 * * *', destructive: true, now: false },
      { name: 'careers.close', cron: '0 * * * *', destructive: false, now: true },
      { name: 'stories.withdraw', cron: '*/15 * * * *', destructive: false, now: true },
    ]);
  });

  test('the retention keys: 12 and 24 months, 1 to 120, not public', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit
        FROM remote_config
       WHERE key IN ('careers.application_retention_months', 'careers.future_roles_retention_months')
       ORDER BY key`;
    expect([...rows]).toEqual([
      {
        key: 'careers.application_retention_months',
        value: 12,
        value_type: 'int',
        is_public: false,
        min: 1,
        max: 120,
        unit: 'months',
      },
      {
        key: 'careers.future_roles_retention_months',
        value: 24,
        value_type: 'int',
        is_public: false,
        min: 1,
        max: 120,
        unit: 'months',
      },
    ]);
  });
});

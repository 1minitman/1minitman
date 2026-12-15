import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0064_badge_worker_schedules.sql (MOD-06-WRK-02, P-0419; TRX-231) on the
// catalogue: the three Black Badge jobs are scheduled, and the refund says it polls.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0064: the Black Badge job schedules', () => {
  test('reminders every 15 minutes, the refund every 5, the liveness purge daily', async () => {
    const rows = await owner<
      { name: string; cron: string; schedule: string; destructive: boolean }[]
    >`
      SELECT name, cron, schedule, is_destructive AS destructive FROM worker_jobs
       WHERE name IN ('badge.reminders', 'badge.refund', 'liveness.purge') ORDER BY name`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      {
        name: 'badge.refund',
        cron: '*/5 * * * *',
        schedule: 'every 5 min (polls not_approved)',
        destructive: false,
      },
      {
        name: 'badge.reminders',
        cron: '*/15 * * * *',
        schedule: 'every 15 min',
        destructive: false,
      },
      { name: 'liveness.purge', cron: '30 3 * * *', schedule: 'daily', destructive: true },
    ]);
  });
});

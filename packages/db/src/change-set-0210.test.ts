import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0210_waitlist_launch_run.sql (P-0645, TRX-428): `waitlist.notify_launch` may be
// run on demand, so its approval's executor can file the run; it stays not destructive and A29's.
// The Jobs page's refusal of a job with run parameters is MOD-02's own test (TRX-181).

const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end({ timeout: 5 });
});

describe.skipIf(!ready)('migration 0210: the launch message is filed by its approval', () => {
  test('waitlist.notify_launch: on demand, not destructive, A29, no cron', async () => {
    const [job] = await owner<Record<string, unknown>[]>`
      SELECT schedule, module, run_now_allowed, is_destructive, is_active, cron
        FROM worker_jobs WHERE name = 'waitlist.notify_launch'`;
    expect({ ...job }).toEqual({
      schedule: 'on demand (approval)',
      module: 'A29',
      run_now_allowed: true,
      is_destructive: false,
      is_active: true,
      cron: null,
    });
  });
});

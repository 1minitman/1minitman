import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0274_exports_scheduled_cron.sql (MOD-18-WRK-02, P-0956, TRX-731): the catalogue
// row of `exports.scheduled` carries its 15-minute cron and is otherwise as the baseline left it.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

describe.skipIf(!ready)('0274 · exports.scheduled cron', () => {
  test('every 15 minutes, module A34, active, not destructive', async () => {
    const [row] = await owner<
      { cron: string | null; module: string; active: boolean; destructive: boolean }[]
    >`
      SELECT cron, module, is_active AS active, is_destructive AS destructive
        FROM worker_jobs WHERE name = 'exports.scheduled'`;
    expect(row).toEqual({ cron: '*/15 * * * *', module: 'A34', active: true, destructive: false });
  });
});

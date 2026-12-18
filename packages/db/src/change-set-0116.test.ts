import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0116_billing_sync_poll.sql (MOD-10-API-03, P-0508; TRX-296; GAP-MOD10-26,
// GAP-MOD10-29): `billing.sync` polls every minute, and a transaction can be marked as waiting to
// be fulfilled, found through its partial index.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0116: billing.sync polls; fulfilment waits are listed', () => {
  test('GAP-MOD10-26: billing.sync every minute, its schedule saying so', async () => {
    const [job] = await owner`
      SELECT cron, schedule, run_now_allowed, is_destructive FROM worker_jobs
       WHERE name = 'billing.sync'`;
    expect({ ...job }).toEqual({
      cron: '* * * * *',
      schedule: 'every minute (polls received RevenueCat events)',
      run_now_allowed: false,
      is_destructive: false,
    });
  });

  test('GAP-MOD10-29: transactions.fulfilment_pending_at, nullable, with its partial index', async () => {
    const [column] = await owner`
      SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'transactions' AND column_name = 'fulfilment_pending_at'`;
    expect({ ...column }).toEqual({ data_type: 'timestamp with time zone', is_nullable: 'YES' });
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes
       WHERE indexname = 'idx_transactions_fulfilment_pending'`;
    expect(index?.def).toContain('WHERE (fulfilment_pending_at IS NOT NULL)');
  });
});

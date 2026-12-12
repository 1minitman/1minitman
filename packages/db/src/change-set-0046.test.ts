import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0046_push_receipts_index.sql (MOD-11-WRK-02c, TRX-193) on a real database:
// the index exists with its key and predicate, and the receipts pass's reads
// (apps/worker/src/notifications/receipts.ts) go through it: the oldest due tickets and the
// expiry. Each plan is read in a transaction that is rolled back, with sequential scans priced
// out, so the check does not depend on how many rows the shared database holds. Nothing is
// written.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

/** The plan of `query`, read with sequential scans priced out and nothing kept. */
const planOf = async (query: (tx: postgres.TransactionSql) => PromiseLike<readonly unknown[]>) => {
  let plan = '';
  try {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      const rows = (await query(tx)) as { 'QUERY PLAN': string }[];
      plan = rows.map((r) => r['QUERY PLAN']).join('\n');
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return plan;
};

describe.skipIf(!ready)('migration 0046: the push receipts index', () => {
  test('the index has its key and predicate', async () => {
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes
       WHERE tablename = 'notification_push_tickets' AND indexname = 'idx_push_tickets_receipt_due'`;
    expect(index?.def).toContain('(created_at)');
    expect(index?.def).toContain('receipt_status IS NULL');
    expect(index?.def).toContain('ticket_id IS NOT NULL');
  });

  test('the due read and the expiry go through idx_push_tickets_receipt_due', async () => {
    const due = await planOf(
      (tx) => tx`EXPLAIN SELECT id, ticket_id FROM notification_push_tickets
                  WHERE receipt_status IS NULL AND ticket_id IS NOT NULL AND ticket_status = 'ok'
                    AND created_at <= now() - interval '15 minutes'
                    AND created_at >= now() - interval '24 hours'
                  ORDER BY created_at, id LIMIT 1000`,
    );
    const expiry = await planOf(
      (tx) => tx`EXPLAIN UPDATE notification_push_tickets
                    SET receipt_status = 'expired', checked_at = now()
                  WHERE receipt_status IS NULL AND ticket_id IS NOT NULL AND ticket_status = 'ok'
                    AND created_at < now() - interval '24 hours'`,
    );
    for (const plan of [due, expiry]) expect(plan).toContain('idx_push_tickets_receipt_due');
  });
});

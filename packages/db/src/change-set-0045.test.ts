import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0045_notification_throttle_indexes.sql (MOD-11-WRK-02b, TRX-192) on a real
// database: both indexes exist with their keys and predicates, and the sibling reads of the
// throttle decisions (apps/worker/src/notifications/throttle.ts) go through them: a member's last
// send in a window, the waiting rows after one, a day's sends, and a non-member's earlier `once`.
// Each plan is read in a transaction that is rolled back, with sequential scans priced out, so the
// check does not depend on how many rows the shared database holds. Nothing is written.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const member = '00000000-0000-4000-8000-000000000045';
const row = '00000000-0000-4000-8000-000000000046';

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

describe.skipIf(!ready)('migration 0045: throttle indexes on notifications', () => {
  test('both indexes have their keys and predicates', async () => {
    const indexes = await owner<{ name: string; def: string }[]>`
      SELECT indexname AS name, indexdef AS def FROM pg_indexes
       WHERE tablename = 'notifications'
         AND indexname IN ('idx_notifications_throttle', 'idx_notifications_throttle_address')
       ORDER BY indexname`;
    expect(indexes.map((i) => i.name)).toEqual([
      'idx_notifications_throttle',
      'idx_notifications_throttle_address',
    ]);
    expect(indexes[0]!.def).toContain('(user_id, template_code, channel, sent_at DESC)');
    expect(indexes[0]!.def).toContain('user_id IS NOT NULL');
    expect(indexes[1]!.def).toContain('(recipient_hash, template_code, channel)');
    expect(indexes[1]!.def).toContain('user_id IS NULL');
  });

  test("a member's sibling reads go through idx_notifications_throttle", async () => {
    const lastSend = await planOf(
      (tx) => tx`EXPLAIN SELECT max(n.sent_at) FROM notifications n
                  WHERE n.user_id = ${member} AND n.template_code = 'N01' AND n.channel = 'push'
                    AND n.id <> ${row} AND n.sent_at > now() - interval '1 hour'`,
    );
    const newerWaiting = await planOf(
      (tx) => tx`EXPLAIN SELECT 1 FROM notifications n
                  WHERE n.user_id = ${member} AND n.template_code = 'N06' AND n.channel = 'push'
                    AND n.id <> ${row} AND n.status IN ('queued', 'batched', 'throttled')
                    AND n.provider IS NULL AND n.collapse_key = 'chat-1'
                    AND (n.created_at, n.id) > (now(), ${row}::uuid)
                  LIMIT 1`,
    );
    const daySends = await planOf(
      (tx) => tx`EXPLAIN SELECT 1 FROM notifications n
                  WHERE n.user_id = ${member} AND n.template_code = 'N10' AND n.channel = 'push'
                    AND n.id <> ${row} AND n.sent_at IS NOT NULL LIMIT 1`,
    );
    for (const plan of [lastSend, newerWaiting, daySends]) {
      expect(plan).toContain('idx_notifications_throttle');
    }
  });

  test("a non-member's earlier `once` goes through idx_notifications_throttle_address", async () => {
    const plan = await planOf(
      (tx) => tx`EXPLAIN SELECT 1 FROM notifications n
                  WHERE n.user_id IS NULL AND n.recipient_hash = '\\x00'::bytea
                    AND n.template_code = 'W01' AND n.channel = 'sms' AND n.id <> ${row}
                    AND n.sent_at IS NOT NULL LIMIT 1`,
    );
    expect(plan).toContain('idx_notifications_throttle_address');
  });
});

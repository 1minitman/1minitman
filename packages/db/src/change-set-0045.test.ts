import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0045_notification_throttle_indexes.sql (MOD-11-WRK-02b, TRX-192) on a real
// database: both indexes exist with their keys and predicates, and the sibling reads of the
// throttle decisions (apps/worker/src/notifications/throttle.ts) go through them: a member's last
// send in a window, the waiting rows after one, a day's sends, and a non-member's earlier `once`.
// Each plan is read in a transaction that is rolled back, with sequential scans priced out, over
// the test's own rows and statistics (P-0444), so the check does not depend on what the shared
// database holds. Nothing is kept: only the table's row estimate, which ANALYZE writes in place, is
// left behind, and afterAll analyzes the table again so that estimate is the real one.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const member = '00000000-0000-4000-8000-000000000045';
const row = '00000000-0000-4000-8000-000000000046';

afterAll(async () => {
  // ANALYZE writes pg_class.reltuples in place, so a rollback keeps the fixture's count: analyze the
  // table as it really is before leaving.
  if (ready) await owner`ANALYZE notifications`;
  await owner.end();
});

class Rollback extends Error {}

/**
 * The plan of `query`, read with sequential scans priced out and nothing kept, over statistics the
 * test sets itself (P-0444). On a near-empty table the planner costs idx_notifications_due (partial,
 * on waiting rows) and idx_notifications_throttle the same, and once churn has bloated the throttle
 * index (another suite's sent rows, inserted and deleted) the due index wins: the plan then hung on
 * what ran before. So the transaction first adds what a live table holds, 200 waiting rows of three
 * other members, and analyzes; the member's sibling reads must still go through the throttle index.
 * That is the case the index exists for, so the check is no weaker.
 */
const planOf = async (query: (tx: postgres.TransactionSql) => PromiseLike<readonly unknown[]>) => {
  let plan = '';
  try {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      await tx`CREATE TEMP TABLE others ON COMMIT DROP AS
               SELECT gen_random_uuid() AS id FROM generate_series(1, 3)`;
      await tx`INSERT INTO users (id, email, first_name, status, onboarding_step)
               SELECT id, 'throttle0045-' || id || '@example.invalid', 'Synthetic', 'active', 10
                 FROM others`;
      await tx`INSERT INTO notifications (user_id, template_code, channel, locale, status, created_at)
               SELECT (SELECT id FROM others ORDER BY id OFFSET g % 3 LIMIT 1),
                      (ARRAY['N01', 'N06', 'N10'])[1 + g % 3], 'push', 'en', 'queued',
                      now() - make_interval(secs => g)
                 FROM generate_series(1, 200) g`;
      await tx`ANALYZE notifications`;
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

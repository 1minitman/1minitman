import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0045_notification_throttle_indexes.sql (MOD-11-WRK-02b, TRX-192) on a real
// database: both indexes exist with their keys and predicates, and the sibling reads of the
// throttle decisions (apps/worker/src/notifications/throttle.ts) go through them: a member's last
// send in a window, the waiting rows after one, a day's sends, and a non-member's earlier `once`.
// Each plan is read over the test's own copy of the table (P-0477): a temporary table made LIKE
// notifications with its indexes, which only this transaction sees. Other files add and remove
// notification rows while this one runs, and the planner's choice followed them (P-0444, P-0477), so
// the copy holds just the test's rows and statistics. The copy's indexes are the real ones under
// other names; each check finds the copy of the index it is about by its definition, so a changed
// 0045 index still fails here. Sequential scans are priced out and the transaction is rolled back,
// so nothing is left behind, not even a row estimate on the shared table.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const member = '00000000-0000-4000-8000-000000000045';
const row = '00000000-0000-4000-8000-000000000046';

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

/** An index definition without its name and table, so a copy compares equal to its source. */
const shape = (def: string) =>
  def.replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ /, 'CREATE $1INDEX ON ');

/**
 * The plan of `query` and the name the copy gave to the shared index `index`. The query reads
 * `notifications`, which inside the transaction is the temporary copy (pg_temp comes first on the
 * search path). The copy holds what a live table holds, 200 waiting rows of three other members,
 * and is analyzed; the member's reads must still go through the throttle index's copy rather than
 * idx_notifications_due's, which is the case the index exists for.
 */
const planOf = async (
  index: string,
  query: (tx: postgres.TransactionSql) => PromiseLike<readonly unknown[]>,
) => {
  let plan = '';
  let copy = '';
  try {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      await tx`CREATE TEMP TABLE notifications
                 (LIKE public.notifications INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES)
                 ON COMMIT DROP`;
      await tx`INSERT INTO pg_temp.notifications (user_id, template_code, channel, locale, status, created_at)
               SELECT ('00000000-0000-4000-8000-00000000010' || g % 3)::uuid,
                      (ARRAY['N01', 'N06', 'N10'])[1 + g % 3], 'push', 'en', 'queued',
                      now() - make_interval(secs => g)
                 FROM generate_series(1, 200) g`;
      await tx`ANALYZE pg_temp.notifications`;
      const [source] = await tx<{ def: string }[]>`
        SELECT indexdef AS def FROM pg_indexes
         WHERE schemaname = 'public' AND tablename = 'notifications' AND indexname = ${index}`;
      const copies = await tx<{ name: string; def: string }[]>`
        SELECT indexname AS name, indexdef AS def FROM pg_indexes
         WHERE schemaname = (SELECT nspname FROM pg_namespace WHERE oid = pg_my_temp_schema())
           AND tablename = 'notifications'`;
      copy = copies.find((c) => source && shape(c.def) === shape(source.def))?.name ?? '';
      const rows = (await query(tx)) as { 'QUERY PLAN': string }[];
      plan = rows.map((r) => r['QUERY PLAN']).join('\n');
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return { plan, copy };
};

/** The plan goes through the copy of `index`, and through no other index. */
const expectThrough = ({ plan, copy }: { plan: string; copy: string }) => {
  expect(copy).not.toBe('');
  const used = [
    ...plan.matchAll(/(?:Index|Index Only|Bitmap Index) Scan(?: Backward)? using (\S+)/g),
  ].map((m) => m[1]);
  expect(used).toEqual([copy]);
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
      'idx_notifications_throttle',
      (tx) => tx`EXPLAIN SELECT max(n.sent_at) FROM notifications n
                  WHERE n.user_id = ${member} AND n.template_code = 'N01' AND n.channel = 'push'
                    AND n.id <> ${row} AND n.sent_at > now() - interval '1 hour'`,
    );
    const newerWaiting = await planOf(
      'idx_notifications_throttle',
      (tx) => tx`EXPLAIN SELECT 1 FROM notifications n
                  WHERE n.user_id = ${member} AND n.template_code = 'N06' AND n.channel = 'push'
                    AND n.id <> ${row} AND n.status IN ('queued', 'batched', 'throttled')
                    AND n.provider IS NULL AND n.collapse_key = 'chat-1'
                    AND (n.created_at, n.id) > (now(), ${row}::uuid)
                  LIMIT 1`,
    );
    const daySends = await planOf(
      'idx_notifications_throttle',
      (tx) => tx`EXPLAIN SELECT 1 FROM notifications n
                  WHERE n.user_id = ${member} AND n.template_code = 'N10' AND n.channel = 'push'
                    AND n.id <> ${row} AND n.sent_at IS NOT NULL LIMIT 1`,
    );
    for (const result of [lastSend, newerWaiting, daySends]) expectThrough(result);
  });

  test("a non-member's earlier `once` goes through idx_notifications_throttle_address", async () => {
    const result = await planOf(
      'idx_notifications_throttle_address',
      (tx) => tx`EXPLAIN SELECT 1 FROM notifications n
                  WHERE n.user_id IS NULL AND n.recipient_hash = '\\x00'::bytea
                    AND n.template_code = 'W01' AND n.channel = 'sms' AND n.id <> ${row}
                    AND n.sent_at IS NOT NULL LIMIT 1`,
    );
    expectThrough(result);
  });
});

import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0037_admin_index_review.sql (MOD-01-DB-followup-unused-index-review, P-0304) on
// a real database: the two unread sign-in log indexes are gone, and the factor id of a session has
// an index that the foreign key's ON DELETE SET NULL can use. PostgreSQL runs that action as
// `UPDATE ONLY admin_sessions SET mfa_factor_id = NULL WHERE $1 = mfa_factor_id`; its plan is read
// in a transaction that is rolled back, with sequential scans priced out, so the check does not
// depend on how many rows the database holds. Nothing is written.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const factor = '00000000-0000-4000-8000-0000000000f1';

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
      plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return plan;
};

describe.skipIf(!ready)('migration 0037: admin index review', () => {
  test('the sign-in log keeps no index by e-mail hash or by country', async () => {
    const rows = await owner<{ name: string }[]>`
      SELECT indexname AS name FROM pg_indexes
       WHERE tablename = 'admin_login_attempts'
         AND indexname IN ('idx_admin_login_recent', 'idx_admin_login_country')`;
    expect(rows.map((row) => row.name)).toEqual([]);
  });

  test("a session's factor id is indexed where it is set", async () => {
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes
       WHERE tablename = 'admin_sessions' AND indexname = 'idx_admin_sessions_factor'`;
    expect(index?.def).toEndWith('USING btree (mfa_factor_id) WHERE (mfa_factor_id IS NOT NULL)');
  });

  test("the foreign key's ON DELETE SET NULL finds a factor's sessions through it", async () => {
    const plan = await planOf(
      (tx) => tx`EXPLAIN UPDATE ONLY admin_sessions SET mfa_factor_id = NULL
                  WHERE ${factor}::uuid = mfa_factor_id`,
    );
    expect(plan).toContain('idx_admin_sessions_factor');
  });
});

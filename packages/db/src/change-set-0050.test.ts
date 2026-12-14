import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0050_admin_login_attempts_admin_index.sql (MOD-01-API-followup-login-attempt-
// filters, P-0380, TRX-201) on a real database: one admin's sign-in attempts have an index in the
// list's keyset order, and the foreign key's ON DELETE SET NULL from admin_users can use it.
// PostgreSQL runs that action as `UPDATE ONLY admin_login_attempts SET admin_id = NULL
// WHERE $1 = admin_id`; its plan is read in a transaction that is rolled back, with sequential
// scans priced out, so the check does not depend on how many rows the database holds. The list's
// own read is checked with a sized fixture in apps/api (hot-queries.test.ts). Nothing is written.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const admin = '00000000-0000-4000-8000-0000000000a5';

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

describe.skipIf(!ready)('migration 0050: an index on the sign-in log by admin', () => {
  test("an admin's attempts are indexed newest first, the id breaking ties", async () => {
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes
       WHERE tablename = 'admin_login_attempts' AND indexname = 'idx_admin_login_admin'`;
    expect(index?.def).toEndWith('USING btree (admin_id, created_at DESC, id DESC)');
  });

  test("the foreign key's ON DELETE SET NULL finds an admin's attempts through it", async () => {
    const plan = await planOf(
      (tx) => tx`EXPLAIN UPDATE ONLY admin_login_attempts SET admin_id = NULL
                  WHERE ${admin}::uuid = admin_id`,
    );
    expect(plan).toContain('idx_admin_login_admin');
  });
});

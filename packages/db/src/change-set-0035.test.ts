import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0035_push_tokens_user_device_index.sql (MOD-11-DB-followup-push-token-index,
// GAP-MOD11-69) on a real database: the index on (user_id, device_id) exists, is not partial, and
// can serve both deletes by member and device (token rotation, forgetting a device). Each plan is
// read in a transaction that is rolled back, with sequential scans priced out, so the check does
// not depend on how many rows the shared database holds. Nothing is written.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const member = '00000000-0000-4000-8000-000000000001';
const device = '00000000-0000-4000-8000-000000000002';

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

describe.skipIf(!ready)('migration 0035: push_tokens (user_id, device_id)', () => {
  test('the index covers member then device, on every row, active or not', async () => {
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes
       WHERE tablename = 'push_tokens' AND indexname = 'idx_push_tokens_user_device'`;
    expect(index?.def).toEndWith('USING btree (user_id, device_id)');
  });

  test('rotation and forget-device delete through it', async () => {
    const rotation = await planOf(
      (tx) => tx`EXPLAIN DELETE FROM push_tokens
                  WHERE user_id = ${member} AND device_id = ${device}
                    AND id <> '00000000-0000-4000-8000-000000000003'`,
    );
    const forget = await planOf(
      (tx) => tx`EXPLAIN DELETE FROM push_tokens
                  WHERE user_id = ${member} AND device_id = ${device} RETURNING id`,
    );
    for (const plan of [rotation, forget]) expect(plan).toContain('idx_push_tokens_user_device');
  });
});

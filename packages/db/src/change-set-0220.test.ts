import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0220_privacy_request_withdrawn.sql (P-0758, TRX-535, GAP-MOD16-45): a privacy
// request may be `withdrawn`; every other unknown status is still refused, the four old ones stay
// allowed, and the file runs a second time cleanly. Every case runs as the owner in a transaction
// that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0220_privacy_request_withdrawn.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

const rolledBack = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** The SQLSTATE of a statement run under a savepoint, or 'ok'. */
const sqlState = async (
  tx: postgres.TransactionSql,
  run: (sp: postgres.TransactionSql) => unknown,
) => {
  try {
    await tx.savepoint(async (sp) => {
      await run(sp);
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const insert = (tx: postgres.TransactionSql, status: string) =>
  tx`INSERT INTO privacy_requests (contact_email, kind, due_at, source, status)
     VALUES (${`c0220-${crypto.randomUUID()}@example.test`}, 'access', now() + interval '30 days',
             'email', ${status})`;

describe.skipIf(!ready)('migration 0220: the withdrawn status of a privacy request', () => {
  test('withdrawn and the four old statuses are accepted; anything else is refused (23514)', async () => {
    const states = await rolledBack(async (tx) => {
      const out: Record<string, string> = {};
      for (const status of [
        'open',
        'in_progress',
        'completed',
        'rejected',
        'withdrawn',
        'cancelled',
      ]) {
        out[status] = await sqlState(tx, (sp) => insert(sp, status));
      }
      return out;
    });
    expect(states).toEqual({
      open: 'ok',
      in_progress: 'ok',
      completed: 'ok',
      rejected: 'ok',
      withdrawn: 'ok',
      cancelled: '23514',
    });
  });

  test('one named CHECK replaces 0001’s, and the file runs a second time cleanly', async () => {
    const checks = await rolledBack(async (tx) => {
      await tx.unsafe(MIGRATION);
      return tx<{ name: string }[]>`
        SELECT conname AS name FROM pg_constraint
         WHERE conrelid = 'privacy_requests'::regclass AND contype = 'c'
           AND pg_get_constraintdef(oid) LIKE '%status%' ORDER BY conname`;
    });
    expect(checks.map((c) => c.name)).toEqual(['ck_privacy_requests_status']);
  });
});

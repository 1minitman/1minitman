import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0211_legal_hold_live_index.sql (MOD-16-API-05a, P-0702, TRX-480, GAP-MOD16-51):
// one protecting hold per subject (pending approval or live). Under 0001's index a rejected request
// blocked every later hold on its subject; under 0211's it does not. The migration runs cleanly over
// rejected and released rows (coordinator, 20 Dec 2026). Every case runs as the owner in a
// transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0211_legal_hold_live_index.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

const rolledBack = async (fn: (tx: postgres.TransactionSql) => Promise<void>) => {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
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

const admin = async (tx: postgres.TransactionSql) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0211-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  return row!.id;
};

const hold = (
  tx: postgres.TransactionSql,
  by: string,
  subject: string,
  status: 'pending_approval' | 'live' | 'rejected' | 'released',
) =>
  tx`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status,
                              released_at, released_by)
     VALUES ('report', ${subject}::uuid, 'Synthetic hold for 0211', ${by}::uuid,
             now() + interval '30 days', ${status},
             ${status === 'released' ? new Date().toISOString() : null}::timestamptz,
             ${status === 'released' ? by : null}::uuid)`;

describe.skipIf(!ready)('change set 0211: one protecting legal hold per subject', () => {
  test('the old index lets a rejected request block its subject; 0211 rebuilds over existing rows and frees it', async () => {
    await rolledBack(async (tx) => {
      const by = await admin(tx);
      const [rejectedSubject, releasedSubject, liveSubject] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ];
      // 0001's index, with the rows a database has before 0211.
      await tx.unsafe('DROP INDEX IF EXISTS uq_legal_hold_live');
      await tx.unsafe(
        'CREATE UNIQUE INDEX uq_legal_hold_live ON legal_holds (scope_kind, scope_id) WHERE released_at IS NULL',
      );
      await hold(tx, by, rejectedSubject, 'rejected');
      await hold(tx, by, releasedSubject, 'released');
      await hold(tx, by, releasedSubject, 'released');
      await hold(tx, by, liveSubject, 'live');
      expect(await sqlState(tx, (sp) => hold(sp, by, rejectedSubject, 'pending_approval'))).toBe(
        '23505',
      );

      await tx.unsafe(MIGRATION);

      // The rejected request no longer blocks; the released ones never did; a live hold still does.
      expect(await sqlState(tx, (sp) => hold(sp, by, rejectedSubject, 'pending_approval'))).toBe(
        'ok',
      );
      expect(await sqlState(tx, (sp) => hold(sp, by, releasedSubject, 'live'))).toBe('ok');
      expect(await sqlState(tx, (sp) => hold(sp, by, liveSubject, 'pending_approval'))).toBe(
        '23505',
      );
      // Running it again changes nothing.
      await tx.unsafe(MIGRATION);
      expect(await sqlState(tx, (sp) => hold(sp, by, liveSubject, 'live'))).toBe('23505');
    });
  });
});

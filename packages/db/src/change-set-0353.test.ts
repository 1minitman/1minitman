import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0353_legal_delete_safe_authorship.sql (P-1287, TRX-1061, GAP-MOD16-12): the
// three keys from the legal tables to admin_users that a CHECK makes non-null are RESTRICT. An
// admin who approved or natively reviewed a legal document, or released a legal hold, cannot be
// deleted, and the row keeps its admin; an admin with none of these can still be deleted. Every
// case runs as the owner in a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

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

const sqlState = async (run: () => PromiseLike<unknown>) => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const admin = async (tx: postgres.TransactionSql) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0353-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  return row!.id;
};

/** A legal document, unique by a version no other test uses. */
const document = async (tx: postgres.TransactionSql, extra: Record<string, unknown>) => {
  const version = `7.${Number.parseInt(crypto.randomUUID().slice(0, 6), 16)}`;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO legal_documents ${tx({
      kind: 'cookies',
      version,
      locale: 'en',
      title: 'Synthetic 0353',
      short_version_md: 'Short',
      body_md: 'Body',
      ...extra,
    })}
    RETURNING id::text`;
  return row!.id;
};

const deleteAdmin = (tx: postgres.TransactionSql, id: string) =>
  sqlState(() => tx.savepoint((sp) => sp`DELETE FROM admin_users WHERE id = ${id}`));

describe.skipIf(!ready)('migration 0353: delete-safe authorship on the legal tables', () => {
  test('the three keys are ON DELETE RESTRICT, and validated', async () => {
    const rows = (
      await owner<{ name: string; action: string; valid: boolean }[]>`
      SELECT conname AS name, confdeltype::text AS action, convalidated AS valid
        FROM pg_constraint
       WHERE conname IN ('legal_documents_approved_by_fkey',
                         'legal_documents_native_reviewed_by_fkey',
                         'legal_holds_released_by_fkey')
       ORDER BY conname`
    ).map((row) => ({ ...row }));
    expect(rows).toEqual([
      { name: 'legal_documents_approved_by_fkey', action: 'r', valid: true },
      { name: 'legal_documents_native_reviewed_by_fkey', action: 'r', valid: true },
      { name: 'legal_holds_released_by_fkey', action: 'r', valid: true },
    ]);
  });

  test('an admin who approved a legal document cannot be deleted; the document keeps its approver', async () => {
    await rolledBack(async (tx) => {
      const approver = await admin(tx);
      const id = await document(tx, { status: 'approved', approved_by: approver });
      expect(await deleteAdmin(tx, approver)).toBe('23503');
      const [row] = await tx<{ approved_by: string }[]>`
        SELECT approved_by::text FROM legal_documents WHERE id = ${id}`;
      expect(row?.approved_by).toBe(approver);
    });
  });

  test('an admin who natively reviewed a legal document cannot be deleted', async () => {
    await rolledBack(async (tx) => {
      const reviewer = await admin(tx);
      await document(tx, {
        locale: 'pcm',
        native_reviewed_by: reviewer,
        native_reviewed_at: new Date().toISOString(),
      });
      expect(await deleteAdmin(tx, reviewer)).toBe('23503');
    });
  });

  test('an admin who released a legal hold cannot be deleted; the hold keeps who released it', async () => {
    await rolledBack(async (tx) => {
      const requester = await admin(tx);
      const releaser = await admin(tx);
      const [hold] = await tx<{ id: string }[]>`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status,
                                 released_at, released_by)
        VALUES ('report', ${crypto.randomUUID()}::uuid, 'Synthetic hold for 0353', ${requester}::uuid,
                now() + interval '30 days', 'released', now(), ${releaser}::uuid)
        RETURNING id::text`;
      expect(await deleteAdmin(tx, releaser)).toBe('23503');
      const [row] = await tx<{ released_by: string }[]>`
        SELECT released_by::text FROM legal_holds WHERE id = ${hold!.id}`;
      expect(row?.released_by).toBe(releaser);
    });
  });

  test('positive control: an admin with no legal record is deleted, and a draft by nobody is untouched', async () => {
    await rolledBack(async (tx) => {
      const idle = await admin(tx);
      const draft = await document(tx, {});
      expect(await deleteAdmin(tx, idle)).toBe('ok');
      const [row] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM legal_documents WHERE id = ${draft}`;
      expect(row?.n).toBe(1);
    });
  });
});

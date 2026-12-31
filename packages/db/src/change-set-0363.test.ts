import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0363_email_suppressions_unused_grants.sql and its roles.sql lines (P-1359,
// TRX-1134) on a real database, as the real logins: the worker's login can no longer UPDATE
// email_suppressions and the admin API's login can no longer INSERT into it, while each keeps what
// its code uses (the worker: SELECT, DELETE and record_email_suppression(); the admin API: SELECT,
// DELETE, and UPDATE for the removal's SELECT ... FOR UPDATE row lock). Every address is synthetic
// and removed again.
const urls = {
  worker: process.env.WORKER_DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const worker = connect(urls.worker);
const admin = connect(urls.admin);
const owner = connect(urls.migration);
const run = randomUUID().slice(0, 8);
const address = (name: string) => `sc0363-${run}-${name}@example.test`;

afterAll(async () => {
  if (ready) await owner`DELETE FROM email_suppressions WHERE email LIKE ${`sc0363-${run}-%`}`;
  await Promise.all([worker.end(), admin.end(), owner.end()]);
});

/** The SQLSTATE a statement fails with, or 'ok'. */
const stateOf = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const reasonOf = async (email: string) =>
  (
    await owner<{ reason: string }[]>`SELECT reason FROM email_suppressions WHERE email = ${email}`
  )[0]?.reason ?? null;

const KINDS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];

const seed = (email: string, reason: string) =>
  owner`INSERT INTO email_suppressions (email, reason) VALUES (${email}, ${reason})`;

describe.skipIf(!ready)('migration 0363: unused grants on email_suppressions taken back', () => {
  test('the grants: worker SELECT and DELETE (and the definer), admin SELECT, UPDATE and DELETE', async () => {
    const held = async (role: string) => {
      const rows = await owner<{ kind: string }[]>`
        SELECT k AS kind FROM unnest(${KINDS}::text[]) WITH ORDINALITY AS t(k, n)
         WHERE has_table_privilege(${role}, 'email_suppressions', k) ORDER BY n`;
      return rows.map((row) => row.kind);
    };
    const [definer] = await owner`
      SELECT has_function_privilege('app_worker', 'record_email_suppression(citext, text)', 'EXECUTE')
               AS "workerDefiner",
             has_function_privilege('app_admin_api', 'record_email_suppression(citext, text)', 'EXECUTE')
               AS "adminDefiner"`;
    const grants = {
      worker: await held('app_worker'),
      admin: await held('app_admin_api'),
      api: await held('app_api'),
      workerDefiner: definer?.workerDefiner,
      adminDefiner: definer?.adminDefiner,
    };
    expect(grants).toEqual({
      worker: ['SELECT', 'DELETE'],
      admin: ['SELECT', 'UPDATE', 'DELETE'],
      api: [],
      workerDefiner: true,
      adminDefiner: false,
    });
  });

  test("the worker's login: a direct UPDATE is refused with 42501; SELECT, DELETE and the definer work", async () => {
    const email = address('worker');
    await seed(email, 'unsubscribe_marketing');
    expect(
      await stateOf(
        worker`UPDATE email_suppressions SET reason = 'hard_bounce' WHERE email = ${email}`,
      ),
    ).toBe('42501');
    expect(await reasonOf(email)).toBe('unsubscribe_marketing');

    // Positive controls on the same login: the read, the definer and the delete it keeps.
    const read = await worker<{ reason: string }[]>`
      SELECT reason FROM email_suppressions WHERE email = ${email}`;
    expect(read.map((row) => row.reason)).toEqual(['unsubscribe_marketing']);
    await worker`SELECT record_email_suppression(${email}::citext, 'complaint'::text)`;
    expect(await reasonOf(email)).toBe('complaint');
    const removed = await worker`DELETE FROM email_suppressions WHERE email = ${email} RETURNING 1`;
    expect(removed.length).toBe(1);
    expect(await reasonOf(email)).toBeNull();
  });

  test("the admin API's login: a direct INSERT is refused with 42501; its removal (FOR UPDATE, then DELETE) and SELECT work", async () => {
    const added = address('admin-insert');
    expect(
      await stateOf(
        admin`INSERT INTO email_suppressions (email, reason) VALUES (${added}, 'manual')`,
      ),
    ).toBe('42501');
    expect(await reasonOf(added)).toBeNull();

    // The A26 removal as delivery-logs.ts makes it: the row locked, then deleted, in one transaction.
    const email = address('admin-remove');
    await seed(email, 'hard_bounce');
    const locked = await admin.begin(async (tx) => {
      const [row] = await tx<{ reason: string }[]>`
        SELECT reason FROM email_suppressions WHERE email = ${email} FOR UPDATE`;
      await tx`DELETE FROM email_suppressions WHERE email = ${email}`;
      return row?.reason ?? null;
    });
    expect(locked).toBe('hard_bounce');
    expect(await reasonOf(email)).toBeNull();

    const listed = address('admin-read');
    await seed(listed, 'complaint');
    const read = await admin<{ reason: string }[]>`
      SELECT reason FROM email_suppressions WHERE email = ${listed}`;
    expect(read.map((row) => row.reason)).toEqual(['complaint']);
  });
});

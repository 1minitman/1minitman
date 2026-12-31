import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0362_email_suppression_definer.sql and its roles.sql lines (P-1354, TRX-1129,
// GAP-MOD11-83) on a real database: the worker's login can no longer INSERT into
// email_suppressions directly, and record_email_suppression() writes the row the worker's old
// direct INSERT wrote (the same reasons, the same ON CONFLICT rule, its own id and created_at).
// Every address is synthetic and removed again.
const urls = {
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const worker = connect(urls.worker);
const owner = connect(urls.migration);
const run = randomUUID().slice(0, 8);
const address = (name: string) => `sc0362-${run}-${name}@example.test`;

afterAll(async () => {
  if (ready) await owner`DELETE FROM email_suppressions WHERE email LIKE ${`sc0362-${run}-%`}`;
  await Promise.all([worker.end(), owner.end()]);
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

describe.skipIf(!ready)(
  'migration 0362: bounce and complaint suppressions through a definer',
  () => {
    test('the definer: pinned search_path, PUBLIC revoked, app_worker its only app caller', async () => {
      const [fn] = await owner`
      SELECT p.prosecdef AS definer,
             'search_path=public, pg_temp' = ANY(p.proconfig) AS path,
             pg_get_function_identity_arguments(p.oid) AS args,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS "publicRole"
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'record_email_suppression'`;
      expect(fn).toEqual({
        definer: true,
        path: true,
        args: 'p_email citext, p_reason text',
        worker: true,
        api: false,
        admin: false,
        publicRole: false,
      });
    });

    test("app_worker holds no INSERT on email_suppressions; it keeps SELECT, the admin API's grants are unchanged", async () => {
      const [grants] = await owner`
      SELECT has_table_privilege('app_worker', 'email_suppressions', 'INSERT') AS "workerInsert",
             has_table_privilege('app_worker', 'email_suppressions', 'SELECT') AS "workerSelect",
             has_table_privilege('app_admin_api', 'email_suppressions', 'SELECT') AS "adminSelect",
             has_table_privilege('app_admin_api', 'email_suppressions', 'DELETE') AS "adminDelete"`;
      expect(grants).toEqual({
        workerInsert: false,
        workerSelect: true,
        adminSelect: true,
        adminDelete: true,
      });
    });

    test("the worker's login: a direct INSERT is refused with permission denied; the definer writes the row", async () => {
      const email = address('direct');
      expect(
        await stateOf(
          worker`INSERT INTO email_suppressions (email, reason) VALUES (${email}, 'hard_bounce')`,
        ),
      ).toBe('42501');
      expect(await reasonOf(email)).toBeNull();
      // Positive control on the same login: the read it keeps.
      expect(
        await stateOf(worker`SELECT reason FROM email_suppressions WHERE email = ${email}`),
      ).toBe('ok');

      await worker`SELECT record_email_suppression(${email}::citext, 'hard_bounce'::text)`;
      const [row] = await owner<{ reason: string; id: string | null; recent: boolean }[]>`
      SELECT reason, id::text AS id, created_at > now() - interval '1 minute' AS recent
        FROM email_suppressions WHERE email = ${email}`;
      expect(row?.reason).toBe('hard_bounce');
      expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row?.recent).toBe(true);
    });

    test('the same ON CONFLICT rule as the old insert: an unsubscribe is raised, every other reason is kept', async () => {
      const seeded = {
        unsubscribed: 'unsubscribe_marketing',
        manual: 'manual',
        bounced: 'hard_bounce',
        complained: 'complaint',
      } as const;
      for (const [name, reason] of Object.entries(seeded)) {
        await owner`INSERT INTO email_suppressions (email, reason) VALUES (${address(name)}, ${reason})`;
      }
      // The address as a different case: the column is citext, so it is the same row.
      await worker`SELECT record_email_suppression(${address('unsubscribed').toUpperCase()}::citext, 'complaint'::text)`;
      await worker`SELECT record_email_suppression(${address('manual')}::citext, 'hard_bounce'::text)`;
      await worker`SELECT record_email_suppression(${address('bounced')}::citext, 'complaint'::text)`;
      await worker`SELECT record_email_suppression(${address('complained')}::citext, 'hard_bounce'::text)`;
      await worker`SELECT record_email_suppression(${address('new')}::citext, 'complaint'::text)`;
      // Twice: no error, nothing changes.
      await worker`SELECT record_email_suppression(${address('new')}::citext, 'hard_bounce'::text)`;
      expect([
        await reasonOf(address('unsubscribed')),
        await reasonOf(address('manual')),
        await reasonOf(address('bounced')),
        await reasonOf(address('complained')),
        await reasonOf(address('new')),
      ]).toEqual(['complaint', 'manual', 'hard_bounce', 'complaint', 'complaint']);
      const [count] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM email_suppressions WHERE email = ${address('unsubscribed')}`;
      expect(count?.n).toBe(1);
    });

    test('only a hard bounce or a complaint, for an address: anything else is refused with 22023', async () => {
      const email = address('refused');
      const refused = await Promise.all([
        stateOf(worker`SELECT record_email_suppression(${email}::citext, 'manual'::text)`),
        stateOf(
          worker`SELECT record_email_suppression(${email}::citext, 'unsubscribe_marketing'::text)`,
        ),
        stateOf(worker`SELECT record_email_suppression(${email}::citext, 'soft_bounce'::text)`),
        stateOf(worker`SELECT record_email_suppression(${email}::citext, NULL::text)`),
        stateOf(worker`SELECT record_email_suppression(NULL::citext, 'hard_bounce'::text)`),
        stateOf(
          worker`SELECT record_email_suppression(${`sc0362-${run}-no-at`}::citext, 'hard_bounce'::text)`,
        ),
      ]);
      expect(refused).toEqual(['22023', '22023', '22023', '22023', '22023', '22023']);
      expect(await reasonOf(email)).toBeNull();
    });
  },
);

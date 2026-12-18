import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0184_privacy_requests_member_rls.sql and its grants in roles/roles.sql (P-0592,
// TRX-377, GAP-MOD16-29) on a real database, as each login: the member API (app_api, with a member
// context), the admin API and the worker. Every attempt runs in a transaction that is rolled back;
// the rows seeded by the owner and the two synthetic members are removed after.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = connect(urls.migration);
const api = connect(urls.api);
const admin = connect(urls.admin);
const worker = connect(urls.worker);
const run = crypto.randomUUID().slice(0, 8);
let me = '';
let other = '';
let mine = '';
let theirs = '';

class Rollback extends Error {}

/** Runs `body` as the member `as` (or none) and rolls back: 'ok', or the refusal's SQLSTATE. */
const attempt = async (
  sql: postgres.Sql,
  as: string | null,
  body: (tx: postgres.TransactionSql) => Promise<unknown>,
): Promise<string> => {
  try {
    await sql.begin(async (tx) => {
      if (as) await tx`SELECT set_config('app.user_id', ${as}, true)`;
      await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (error instanceof Rollback) return 'ok';
    return (error as { code?: string }).code ?? 'error';
  }
  return 'ok';
};

describe.skipIf(!ready)('migration 0184: privacy requests under row-level security', () => {
  beforeAll(async () => {
    const users = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`pr.${run}.1@example.test`}, 'Synthetic', 'Member', 'active', 10),
             (${`pr.${run}.2@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`;
    [me, other] = users.map((r) => r.id) as [string, string];
    const rows = await owner<{ id: string }[]>`
      INSERT INTO privacy_requests (user_id, kind, field, due_at, source)
      VALUES (${me}::uuid, 'erase_sensitive', 'faith', now() + interval '30 days', 'app'),
             (${other}::uuid, 'erase_sensitive', 'genotype', now() + interval '30 days', 'app')
      RETURNING id::text AS id`;
    [mine, theirs] = rows.map((r) => r.id) as [string, string];
  });
  afterAll(async () => {
    await owner`DELETE FROM privacy_requests WHERE user_id IN (${me}::uuid, ${other}::uuid)`;
    await owner`DELETE FROM users WHERE email LIKE ${`pr.${run}.%`}`;
    await Promise.all([owner.end(), api.end(), admin.end(), worker.end()]);
  });

  test('row security is on, with a member read and a member insert policy and nothing else', async () => {
    const [table] = await owner<{ rls: boolean }[]>`
      SELECT relrowsecurity AS rls FROM pg_class WHERE relname = 'privacy_requests'`;
    expect(table!.rls).toBe(true);
    const policies = await owner<{ name: string; cmd: string }[]>`
      SELECT policyname AS name, cmd FROM pg_policies
       WHERE tablename = 'privacy_requests' ORDER BY policyname`;
    expect([...policies]).toEqual([
      { name: 'privacy_requests_member_open', cmd: 'INSERT' },
      { name: 'privacy_requests_member_read', cmd: 'SELECT' },
    ]);
  });

  test('a member reads only their own requests', async () => {
    let seen: string[] = [];
    expect(
      await attempt(api, me, async (tx) => {
        seen = (await tx<{ id: string }[]>`SELECT id::text AS id FROM privacy_requests`).map(
          (r) => r.id,
        );
      }),
    ).toBe('ok');
    expect(seen).toContain(mine);
    expect(seen).not.toContain(theirs);
    let none = -1;
    await attempt(api, null, async (tx) => {
      none = (await tx`SELECT 1 FROM privacy_requests WHERE id = ${mine}::uuid`).length;
    });
    expect(none).toBe(0);
  });

  test('a member opens their own erase_sensitive request from the app, and reads its due date back', async () => {
    let due: unknown = null;
    expect(
      await attempt(api, me, async (tx) => {
        const [row] = await tx`
          INSERT INTO privacy_requests (user_id, kind, field, due_at, source)
          VALUES (${me}::uuid, 'erase_sensitive', 'genotype', now() + interval '30 days', 'app')
          RETURNING due_at`;
        due = row?.due_at;
      }),
    ).toBe('ok');
    expect(due).not.toBeNull();
  });

  test('a member cannot open one for another member, of another kind, from another source or in another state', async () => {
    const insert = (who: string, kind: string, source: string) =>
      attempt(
        api,
        me,
        (tx) => tx`
          INSERT INTO privacy_requests (user_id, kind, field, due_at, source)
          VALUES (${who}::uuid, ${kind}::privacy_request_t, 'faith', now() + interval '30 days',
                  ${source})`,
      );
    expect(await insert(other, 'erase_sensitive', 'app')).toBe('42501');
    expect(await insert(me, 'erase_account', 'app')).toBe('42501');
    expect(await insert(me, 'access', 'app')).toBe('42501');
    expect(await insert(me, 'erase_sensitive', 'admin')).toBe('42501');
    expect(await insert(me, 'erase_sensitive', 'email')).toBe('42501');
    // Columns outside the member's INSERT grant (roles.sql) are refused before the policy runs.
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`
          INSERT INTO privacy_requests (user_id, kind, field, due_at, source, status)
          VALUES (${me}::uuid, 'erase_sensitive', 'faith', now() + interval '30 days', 'app',
                  'completed')`,
      ),
    ).toBe('42501');
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`
          INSERT INTO privacy_requests (user_id, kind, field, due_at, source, notes)
          VALUES (${me}::uuid, 'erase_sensitive', 'faith', now() + interval '30 days', 'app', 'x')`,
      ),
    ).toBe('42501');
  });

  test('a member can neither update nor delete a request, their own or not, with or without WHERE', async () => {
    // Refused by privilege (42501), not silently skipped by a missing row policy: a bare UPDATE
    // with no SELECT-visible row would otherwise report zero rows and no error.
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`UPDATE privacy_requests SET due_at = now() WHERE id = ${mine}::uuid`,
      ),
    ).toBe('42501');
    expect(
      await attempt(api, me, (tx) => tx`UPDATE privacy_requests SET status = 'completed'`),
    ).toBe('42501');
    expect(
      await attempt(api, me, (tx) => tx`DELETE FROM privacy_requests WHERE id = ${mine}::uuid`),
    ).toBe('42501');
    expect(await attempt(api, me, (tx) => tx`DELETE FROM privacy_requests`)).toBe('42501');
    const [kept] = await owner<{ status: string; n: number }[]>`
      SELECT min(status) AS status, count(*)::int AS n FROM privacy_requests
       WHERE id IN (${mine}::uuid, ${theirs}::uuid)`;
    expect(kept).toEqual({ status: 'open', n: 2 });
  });

  test('the admin API and the worker are unaffected: every row, read and updated', async () => {
    for (const login of [admin, worker]) {
      let seen = -1;
      let updated = -1;
      expect(
        await attempt(login, null, async (tx) => {
          seen = (
            await tx`SELECT 1 FROM privacy_requests WHERE id IN (${mine}::uuid, ${theirs}::uuid)`
          ).length;
          updated = (
            await tx`UPDATE privacy_requests SET status = 'in_progress'
                      WHERE id IN (${mine}::uuid, ${theirs}::uuid)`
          ).count;
        }),
      ).toBe('ok');
      expect(seen).toBe(2);
      expect(updated).toBe(2);
    }
  });
});

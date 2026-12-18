import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0196_account_deletion_requests.sql and its grants in roles/roles.sql (P-0624,
// TRX-407; coordinator rulings of 16 Dec 2026) on a real database, as each login: the member API
// (app_api, with a member context), the admin API and the worker. Every attempt runs in a
// transaction that is rolled back; the synthetic members (and with them their deletion rows and
// profiles, ON DELETE CASCADE) are removed after with the owner login.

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
const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
const made: string[] = [];
let me = '';
let other = '';
let mine = '';
let theirs = '';

const REQUEST = 'request_account_deletion(uuid, text[], text, boolean, text, boolean, text)';
const CANCEL = 'cancel_account_deletion(uuid)';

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

/** A synthetic member with a profile, in `status`; the profile hidden for `hidden` when given. */
const member = async (status: string, hidden?: string) => {
  const n = made.length;
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO users (email, first_name, last_name, status, onboarding_step,
                       deletion_scheduled_for)
    VALUES (${`del.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status}::account_status_t, 10,
            CASE WHEN ${status} = 'deletion_pending' THEN now() END)
    RETURNING id::text AS id`;
  const id = row!.id;
  made.push(id);
  await owner`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                          is_hidden, hidden_reason)
    VALUES (${id}::uuid, ${`Del${letters}${'abcdefghijklmnop'[n] ?? 'z'}`}, DATE '1995-01-01',
            'woman', 'men', 'long_term', ${hidden !== undefined}, ${hidden ?? null})`;
  return id;
};

/** Calls request_account_deletion() as the member API for `who`, in `as`'s context. */
const request = (tx: postgres.TransactionSql, who: string, reauth: string | null = 'password') =>
  tx`SELECT request_account_deletion(${who}::uuid, '{cost,met}'::text[], NULL, false,
                                     ${reauth}, false) AS due`;

describe.skipIf(!ready)('migration 0196: account deletions, Keep and the erase-now CHECK', () => {
  beforeAll(async () => {
    me = await member('active');
    other = await member('active');
    const rows = await owner<{ id: string }[]>`
      INSERT INTO account_deletions (user_id, reasons, reauth_method, requested_at, scheduled_for,
                                     status, source)
      VALUES (${me}::uuid, '{cost}', 'password', now() - interval '30 days',
              now() - interval '16 days', 'cancelled', 'member'),
             (${other}::uuid, '{few}', 'password', now() - interval '30 days',
              now() - interval '16 days', 'cancelled', 'member')
      RETURNING id::text AS id`;
    [mine, theirs] = rows.map((r) => r.id) as [string, string];
  });
  afterAll(async () => {
    if (made.length > 0) {
      await owner`DELETE FROM users WHERE id = ANY(${`{${made.join(',')}}`}::uuid[])`;
    }
    await Promise.all([owner.end(), api.end(), admin.end(), worker.end()]);
  });

  test('row security is on, with one member read policy and nothing else', async () => {
    const [table] = await owner<{ rls: boolean; force: boolean }[]>`
      SELECT relrowsecurity AS rls, relforcerowsecurity AS force
        FROM pg_class WHERE relname = 'account_deletions'`;
    expect(table).toEqual({ rls: true, force: false });
    const policies = await owner<{ name: string; cmd: string }[]>`
      SELECT policyname AS name, cmd FROM pg_policies
       WHERE tablename = 'account_deletions' ORDER BY policyname`;
    expect([...policies]).toEqual([{ name: 'account_deletions_member_read', cmd: 'SELECT' }]);
  });

  test('a member reads only their own deletion rows; no member context reads none', async () => {
    let seen: string[] = [];
    expect(
      await attempt(api, me, async (tx) => {
        seen = (await tx<{ id: string }[]>`SELECT id::text AS id FROM account_deletions`).map(
          (r) => r.id,
        );
      }),
    ).toBe('ok');
    expect(seen).toContain(mine);
    expect(seen).not.toContain(theirs);
    let none = -1;
    await attempt(api, null, async (tx) => {
      none = (await tx`SELECT 1 FROM account_deletions WHERE id = ${mine}::uuid`).length;
    });
    expect(none).toBe(0);
  });

  test('the member API cannot insert, update or delete a deletion row, even a bare UPDATE with no WHERE', async () => {
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`
          INSERT INTO account_deletions (user_id, reauth_method, scheduled_for)
          VALUES (${me}::uuid, 'password', now() + interval '14 days')`,
      ),
    ).toBe('42501');
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`UPDATE account_deletions SET status = 'scheduled' WHERE id = ${mine}::uuid`,
      ),
    ).toBe('42501');
    // Refused by privilege, not silently skipped by a missing policy.
    expect(
      await attempt(api, me, (tx) => tx`UPDATE account_deletions SET store_cancel_warned = true`),
    ).toBe('42501');
    expect(
      await attempt(api, me, (tx) => tx`DELETE FROM account_deletions WHERE id = ${mine}::uuid`),
    ).toBe('42501');
    expect(await attempt(api, me, (tx) => tx`DELETE FROM account_deletions`)).toBe('42501');
    const [kept] = await owner<{ status: string; n: number }[]>`
      SELECT min(status::text) AS status, count(*)::int AS n FROM account_deletions
       WHERE id IN (${mine}::uuid, ${theirs}::uuid)`;
    expect(kept).toEqual({ status: 'cancelled', n: 2 });
  });

  test('both definers refuse another member and a member login with no member context (42501)', async () => {
    expect(await attempt(api, me, (tx) => request(tx, other))).toBe('42501');
    expect(await attempt(api, null, (tx) => request(tx, me))).toBe('42501');
    expect(await attempt(api, me, (tx) => tx`SELECT cancel_account_deletion(${other}::uuid)`)).toBe(
      '42501',
    );
    expect(await attempt(api, null, (tx) => tx`SELECT cancel_account_deletion(${me}::uuid)`)).toBe(
      '42501',
    );
  });

  test('definers with a pinned search_path; PUBLIC has no EXECUTE; only the member API is granted', async () => {
    const defs = await owner<{ name: string; definer: boolean; path: boolean; pub: boolean }[]>`
      SELECT p.proname AS name, p.prosecdef AS definer,
             coalesce('search_path=public, pg_temp' = ANY(p.proconfig), false) AS path,
             EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS pub
        FROM pg_proc p
       WHERE p.proname IN ('request_account_deletion', 'cancel_account_deletion')
       ORDER BY 1`;
    expect([...defs]).toEqual([
      { name: 'cancel_account_deletion', definer: true, path: true, pub: false },
      { name: 'request_account_deletion', definer: true, path: true, pub: false },
    ]);
    const grants = await owner<{ fn: string; role: string; can: boolean }[]>`
      SELECT f.fn, r.role, has_function_privilege(r.role, f.fn, 'EXECUTE') AS can
        FROM (VALUES (${REQUEST}), (${CANCEL})) f(fn),
             (VALUES ('app_api'), ('app_admin_api'), ('app_worker')) r(role)`;
    expect(grants.map((g) => `${g.fn.split('(')[0]} ${g.role} ${g.can}`).sort()).toEqual([
      'cancel_account_deletion app_admin_api false',
      'cancel_account_deletion app_api true',
      'cancel_account_deletion app_worker false',
      'request_account_deletion app_admin_api false',
      'request_account_deletion app_api true',
      'request_account_deletion app_worker false',
    ]);
  });

  test('a request schedules day 14 with the previous status, sets deletion_pending and hides the profile', async () => {
    const who = await member('restricted');
    let row: Record<string, unknown> | undefined;
    let user: Record<string, unknown> | undefined;
    let profile: Record<string, unknown> | undefined;
    let due: unknown;
    expect(
      await attempt(api, who, async (tx) => {
        const [first] = await request(tx, who, 'email_code');
        due = first?.due;
        [row] = await tx`
          SELECT status::text AS status, source, reauth_method, previous_status::text AS previous,
                 scheduled_for = requested_at + interval '14 days' AS day14,
                 scheduled_for AS scheduled_for, reasons
            FROM account_deletions WHERE user_id = ${who}::uuid`;
        [user] = await tx`
          SELECT status::text AS status, deletion_scheduled_for FROM users WHERE id = ${who}::uuid`;
        [profile] = await tx`
          SELECT is_hidden, hidden_reason FROM profiles WHERE user_id = ${who}::uuid`;
      }),
    ).toBe('ok');
    expect(row).toMatchObject({
      status: 'scheduled',
      source: 'member',
      reauth_method: 'email_code',
      previous: 'restricted',
      day14: true,
      reasons: ['cost', 'met'],
    });
    const at = (value: unknown) => new Date(value as string | Date).getTime();
    expect(at(row?.scheduled_for)).toBe(at(due));
    expect(user?.status).toBe('deletion_pending');
    expect(at(user?.deletion_scheduled_for)).toBe(at(due));
    expect(profile).toEqual({ is_hidden: true, hidden_reason: 'deletion_pending' });
  });

  test('a second request, a suspended or banned member, and an unknown method are refused', async () => {
    const who = await member('active');
    expect(
      await attempt(api, who, async (tx) => {
        await request(tx, who);
        await request(tx, who);
      }),
    ).toBe('55000');
    for (const status of ['suspended', 'banned']) {
      const held = await member(status);
      expect(await attempt(api, held, (tx) => request(tx, held))).toBe('55000');
    }
    expect(await attempt(api, who, (tx) => request(tx, who, 'sms'))).toBe('23514');
    // A member row needs its re-auth method (ck_deletion_source).
    expect(await attempt(api, who, (tx) => request(tx, who, null))).toBe('23514');
    expect(
      await attempt(
        api,
        who,
        (tx) => tx`SELECT request_account_deletion(${who}::uuid, '{}', NULL, false, NULL, false,
                                                   'admin_erase')`,
      ),
    ).toBe('22023');
  });

  test('Keep cancels, restores the previous status and shows only a profile this deletion hid', async () => {
    const shown = await member('active');
    const hiddenElse = await member('restricted', 'restricted');
    for (const [who, before, hidden] of [
      [shown, 'active', { is_hidden: false, hidden_reason: null }],
      [hiddenElse, 'restricted', { is_hidden: true, hidden_reason: 'restricted' }],
    ] as const) {
      let state: Record<string, unknown> | undefined;
      expect(
        await attempt(api, who, async (tx) => {
          await request(tx, who);
          await tx`SELECT cancel_account_deletion(${who}::uuid)`;
          [state] = await tx`
            SELECT u.status::text AS status, u.deletion_scheduled_for, p.is_hidden, p.hidden_reason,
                   d.status::text AS deletion, d.cancelled_at IS NOT NULL AS cancelled
              FROM users u JOIN profiles p ON p.user_id = u.id
              JOIN account_deletions d ON d.user_id = u.id
             WHERE u.id = ${who}::uuid`;
        }),
      ).toBe('ok');
      expect(state).toEqual({
        status: before,
        deletion_scheduled_for: null,
        ...hidden,
        deletion: 'cancelled',
        cancelled: true,
      });
    }
  });

  test('Keep with nothing scheduled, after execution, or of a console-made row is refused (55000)', async () => {
    const who = await member('active');
    expect(await attempt(api, who, (tx) => tx`SELECT cancel_account_deletion(${who}::uuid)`)).toBe(
      '55000',
    );
    const executed = await member('deletion_pending');
    await owner`
      INSERT INTO account_deletions (user_id, reauth_method, requested_at, scheduled_for, status,
                                     executed_at)
      VALUES (${executed}::uuid, 'password', now() - interval '14 days', now(), 'executed', now())`;
    expect(
      await attempt(api, executed, (tx) => tx`SELECT cancel_account_deletion(${executed}::uuid)`),
    ).toBe('55000');
    const erased = await member('deletion_pending');
    await owner`
      INSERT INTO account_deletions (user_id, reauth_method, scheduled_for, source)
      VALUES (${erased}::uuid, NULL, now(), 'admin_erase')`;
    expect(
      await attempt(api, erased, (tx) => tx`SELECT cancel_account_deletion(${erased}::uuid)`),
    ).toBe('55000');
  });

  test('the CHECKs: admin_erase may be due earlier, every other source at +14 days; email_code is a method', async () => {
    const insert = (source: string, reauth: string | null, due: string) =>
      attempt(
        admin,
        null,
        (tx) => tx`
          INSERT INTO account_deletions (user_id, reauth_method, requested_at, scheduled_for,
                                         source, status)
          VALUES (${me}::uuid, ${reauth}, now(), now() + ${due}::interval, ${source}, 'cancelled')`,
      );
    expect(await insert('admin_erase', null, '0 days')).toBe('ok');
    expect(await insert('admin_erase', null, '3 days')).toBe('ok');
    expect(await insert('admin_erase', null, '14 days')).toBe('ok');
    expect(await insert('admin_erase', null, '15 days')).toBe('23514');
    expect(await insert('admin_erase', null, '-1 hour')).toBe('23514');
    expect(await insert('member', 'password', '0 days')).toBe('23514');
    expect(await insert('member', 'email_code', '14 days')).toBe('ok');
    expect(await insert('member', 'sms', '14 days')).toBe('23514');
    expect(await insert('privacy_request', null, '0 days')).toBe('23514');
    expect(await insert('privacy_request', null, '14 days')).toBe('ok');
    expect(await insert('admin_duplicate', null, '0 days')).toBe('23514');
    expect(await insert('admin_duplicate', null, '14 days')).toBe('ok');
    // ck_deletion_source keeps its meaning: a method only on member rows.
    expect(await insert('admin_erase', 'password', '0 days')).toBe('23514');
  });

  test('the admin API and the worker are unaffected: every row, read and updated', async () => {
    for (const login of [admin, worker]) {
      let seen = -1;
      let updated = -1;
      expect(
        await attempt(login, null, async (tx) => {
          seen = (
            await tx`SELECT 1 FROM account_deletions WHERE id IN (${mine}::uuid, ${theirs}::uuid)`
          ).length;
          updated = (
            await tx`UPDATE account_deletions SET reminder_sent_at = now()
                      WHERE id IN (${mine}::uuid, ${theirs}::uuid)`
          ).count;
        }),
      ).toBe('ok');
      expect(seen).toBe(2);
      expect(updated).toBe(2);
    }
  });
});

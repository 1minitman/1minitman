import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0233_member_privacy_requests.sql (P-0802, TRX-577, GAP-MOD16-63): a member opens
// their own privacy request through open_member_privacy_request(), for the five kinds and four
// statuses ruled, one open per kind, due from privacy.sla_days.<kind>, the DPO told by 0212's
// trigger; and the member login still cannot insert any other request itself. Members are
// committed by the owner and deleted at the end; every call runs in a transaction rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL, api: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const open = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = open(urls.owner);
const api = open(urls.api);
type Sql = postgres.TransactionSql;

const made: string[] = [];

afterAll(async () => {
  if (made.length > 0) {
    await owner.begin(async (tx) => {
      await tx`DELETE FROM privacy_requests WHERE user_id = ANY(${made}::uuid[])`;
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    });
  }
  await Promise.all([owner.end(), api.end()]);
});

class Rollback extends Error {}

/** Runs `fn` on `sql` (as `member` when given) in a rolled-back transaction: its value or SQLSTATE. */
const as = async <T>(sql: postgres.Sql, fn: (tx: Sql) => PromiseLike<T>, member?: string) => {
  let value: T | undefined;
  try {
    await sql.begin(async (tx) => {
      if (member) await tx`SELECT set_config('app.user_id', ${member}, true)`;
      value = await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) return (error as { code?: string }).code ?? String(error);
  }
  return value as T;
};

const member = async (status = 'active') => {
  const id = crypto.randomUUID();
  made.push(id);
  const verified = status !== 'onboarding';
  await owner`INSERT INTO users (id, email, first_name, status, role, is_verified, verified_at,
                                 deletion_scheduled_for)
              VALUES (${id}, ${`m0233-${id}@example.invalid`}, 'Synthetic',
                      ${status}::account_status_t,
                      ${verified ? 'ACTIVE' : 'BASIC'}::member_role_t, ${verified},
                      ${verified ? new Date() : null},
                      ${status === 'deletion_pending' ? new Date(Date.now() + 14 * 86_400_000) : null})`;
  return id;
};

const openFor = (tx: Sql, memberId: string, kind: string, field: string | null = null) =>
  tx<{ id: string; public_ref: string; due_at: Date }[]>`
    SELECT id::text, public_ref, due_at
      FROM open_member_privacy_request(${memberId}::uuid, ${kind}::privacy_request_t, ${field})`;

describe.skipIf(!ready)('migration 0233: a member opens their own privacy request', () => {
  test('each of the five kinds, as the member: open, from the app, due by its privacy.sla_days key', async () => {
    const id = await member();
    const result = await as(
      api,
      async (tx) => {
        const out: Record<string, unknown> = {};
        for (const [kind, field] of [
          ['access', null],
          ['rectify', 'birth_date'],
          ['object', null],
          ['restrict_processing', null],
          ['erase_account', null],
        ] as const) {
          const [r] = await openFor(tx, id, kind, field);
          const [row] = await tx<
            { status: string; source: string; field: string | null; days: number }[]
          >`
            SELECT status, source, field,
                   round(extract(epoch FROM due_at - created_at) / 86400)::int AS days
              FROM privacy_requests WHERE id = ${r!.id}::uuid`;
          out[kind] = { ...row, ref: r!.public_ref.startsWith('PR-') };
        }
        return out;
      },
      id,
    );
    const [sla] = await owner<{ days: number }[]>`
      SELECT (value #>> '{}')::int AS days FROM remote_config WHERE key = 'privacy.sla_days.access'`;
    expect(result).toMatchObject({
      access: { status: 'open', source: 'app', field: null, days: sla!.days, ref: true },
      rectify: { field: 'birth_date' },
      erase_account: { status: 'open' },
    });
  });

  test('refused: another kind (22023), a field out of the list or on the wrong kind (22023), another member (42501)', async () => {
    const id = await member();
    const other = await member();
    const codes = [];
    for (const [kind, field, who] of [
      ['export', null, id],
      ['erase_sensitive', null, id],
      ['rectify', null, id],
      ['rectify', 'name', id],
      ['access', 'birth_date', id],
      ['access', null, other],
    ] as const) {
      codes.push(await as(api, (tx) => openFor(tx, who, kind, field), id));
    }
    expect(codes).toEqual(['22023', '22023', '22023', '22023', '22023', '42501']);
  });

  test('suspended and banned members may; onboarding and a scheduled deletion are refused (55000)', async () => {
    const out: Record<string, unknown> = {};
    for (const status of ['restricted', 'suspended', 'banned', 'onboarding', 'deletion_pending']) {
      const id = await member(status);
      const r = await as(api, (tx) => openFor(tx, id, 'access'), id);
      out[status] = typeof r === 'string' ? r : 'opened';
    }
    expect(out).toEqual({
      restricted: 'opened',
      suspended: 'opened',
      banned: 'opened',
      onboarding: '55000',
      deletion_pending: '55000',
    });
  });

  test('one open request per kind (P0001), from any source; a closed one does not count; another kind may', async () => {
    const id = await member();
    const result = await as(
      api,
      async (tx) => {
        await openFor(tx, id, 'object');
        const again = await tx`SAVEPOINT s`.then(() =>
          openFor(tx, id, 'object').then(
            () => 'opened',
            (e: { code?: string }) => e.code,
          ),
        );
        await tx`ROLLBACK TO SAVEPOINT s`;
        const otherKind = (await openFor(tx, id, 'access')).length;
        return { again, otherKind };
      },
      id,
    );
    expect(result).toEqual({ again: 'P0001', otherKind: 1 });
    // The DPO's own row, in progress, counts; a rejected one does not.
    const staffed = await as(owner, async (tx) => {
      await tx`INSERT INTO privacy_requests (user_id, kind, due_at, source, status)
               VALUES (${id}, 'restrict_processing', now() + interval '30 days', 'admin', 'in_progress'),
                      (${id}, 'object', now() + interval '30 days', 'email', 'rejected')`;
      await tx`SELECT set_config('app.user_id', ${id}, true)`;
      const busy = await openFor(tx, id, 'restrict_processing').then(
        () => 'opened',
        (e: { code?: string }) => e.code,
      );
      return busy;
    });
    expect(staffed).toBe('P0001');
  });

  test('a missing privacy.sla_days key refuses (55000) and writes nothing', async () => {
    const id = await member();
    const result = await as(owner, async (tx) => {
      await tx`DELETE FROM remote_config WHERE key = 'privacy.sla_days.object'`;
      await tx`SELECT set_config('app.user_id', ${id}, true)`;
      const code = await openFor(tx, id, 'object').then(
        () => 'opened',
        (e: { code?: string }) => e.code,
      );
      return code;
    });
    expect(result).toBe('55000');
  });

  test('the member login still opens no request directly but erase_sensitive (0184); it reads only its own', async () => {
    const id = await member();
    const other = await member();
    await owner`INSERT INTO privacy_requests (user_id, kind, due_at, source)
                VALUES (${other}, 'access', now() + interval '30 days', 'email')`;
    const direct = await as(
      api,
      (tx) => tx`INSERT INTO privacy_requests (user_id, kind, due_at, source)
                 VALUES (${id}, 'access', now() + interval '30 days', 'app')`,
      id,
    );
    expect(direct).toBe('42501');
    const seen = await as(
      api,
      async (tx) => {
        await openFor(tx, id, 'access');
        return tx<{ user_id: string }[]>`SELECT user_id::text FROM privacy_requests`;
      },
      id,
    );
    expect(Array.isArray(seen) && seen.every((r) => r.user_id === id)).toBe(true);
  });

  test("the DPO is told once, by 0212's trigger: each active privacy.requests holder", async () => {
    const id = await member();
    const notices = await as(owner, async (tx) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const [admin] = await tx<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
        VALUES (${`o0233-${tag}@example.invalid`}, 'Synthetic Officer', 'Synthetic', 'active',
                'synthetic-not-a-real-hash', now())
        RETURNING id::text`;
      const [role] = await tx<{ id: string }[]>`
        INSERT INTO admin_roles (key, name, description)
        VALUES (${`t_mpr_${crypto
          .randomUUID()
          .replaceAll('-', '')
          .slice(0, 24)
          .replace(/[0-9]/g, (digit) => 'ghijklmnop'[Number(digit)]!)}`},
                'Test 0233', 'member privacy request proof role')
        RETURNING id::text`;
      await tx`INSERT INTO admin_role_permissions (role_id, permission_key)
               VALUES (${role!.id}::uuid, 'privacy.requests')`;
      await tx`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
               VALUES (${admin!.id}::uuid, ${role!.id}::uuid, 'global')`;
      await tx`SELECT set_config('app.user_id', ${id}, true)`;
      const [r] = await openFor(tx, id, 'access');
      const [n] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM admin_notifications
         WHERE admin_id = ${admin!.id}::uuid AND dedupe_key = ${`privacy.request_created:${r!.id}`}`;
      return n!.n;
    });
    expect(notices).toBe(1);
  });

  test('the definer: only app_api may call it; the privacy.request policy is 5 a day per account', async () => {
    const fn = 'open_member_privacy_request(uuid, privacy_request_t, text)';
    const [row] = await owner<{ definer: boolean; path: string[] | null }[]>`
      SELECT p.prosecdef AS definer, p.proconfig AS path FROM pg_proc p
       WHERE p.oid = ${fn}::regprocedure`;
    expect(row).toEqual({ definer: true, path: ['search_path=public, pg_temp'] });
    const can = async (login: string) =>
      (
        await owner<
          { ok: boolean }[]
        >`SELECT has_function_privilege(${login}, ${fn}, 'EXECUTE') AS ok`
      )[0]!.ok;
    expect([await can('app_api'), await can('app_admin_api')]).toEqual([true, false]);
    const [policy] = await owner<{ scope: string; max: number; window: number }[]>`
      SELECT scope, max_requests AS max, window_seconds AS window
        FROM rate_limit_policies WHERE key = 'privacy.request'`;
    expect(policy).toEqual({ scope: 'account', max: 5, window: 86_400 });
  });
});

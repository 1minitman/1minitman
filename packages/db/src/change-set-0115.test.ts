import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0115_entitlement_service.sql (MOD-10-API-02, P-0507, TRX-295): MOD-10 rule 4 in
// the database (grants and role history written only by the entitlement service's definer
// functions; users.role and plan only through them), who may grant what (GAP-MOD10-22), and the
// matrix version of rule 18. Fixtures are committed by the owner and deleted at the end; every
// call as an app login runs in a transaction that is rolled back.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const open = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = open(urls.owner);
const logins = { api: open(urls.api), admin: open(urls.admin), worker: open(urls.worker) };
type Login = keyof typeof logins;
type Sql = postgres.TransactionSql;

const made: string[] = [];
let adminId = '';

afterAll(async () => {
  if (made.length > 0) {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM role_history WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM entitlement_grants WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    });
  }
  if (adminId) await owner`DELETE FROM admin_users WHERE id = ${adminId}`;
  await Promise.all([owner.end(), ...Object.values(logins).map((l) => l.end())]);
});

beforeAll(async () => {
  if (!ready) return;
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0115-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  adminId = row!.id;
});

class Rollback extends Error {}

/** Runs `fn` as `login` (in `memberId`'s context when given), rolled back; its value or error code. */
const as = async <T>(
  login: Login,
  fn: (tx: Sql) => PromiseLike<T>,
  memberId?: string,
): Promise<T | string> => {
  let value: T | undefined;
  try {
    await logins[login].begin(async (tx) => {
      if (memberId) await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) return (error as { code?: string }).code ?? String(error);
  }
  return value as T;
};

/** A member, committed by the owner: verified (ACTIVE, free) unless `basic`. */
const member = async (basic = false) => {
  const id = crypto.randomUUID();
  made.push(id);
  await owner`INSERT INTO users (id, email, first_name, status, role, is_verified, verified_at)
              VALUES (${id}, ${`m0115-${id}@example.invalid`}, 'Synthetic', 'active',
                      ${basic ? 'BASIC' : 'ACTIVE'}::member_role_t, ${!basic},
                      ${basic ? null : new Date()})`;
  return id;
};

const badgeGrant = async (memberId: string) => {
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO entitlement_grants (user_id, source, grants_verified)
    VALUES (${memberId}, 'badge', true) RETURNING id::text`;
  return row!.id;
};

const roleOf = async (tx: Sql, id: string) =>
  (
    await tx<{ role: string; plan: string }[]>`
    SELECT role::text AS role, plan::text AS plan FROM users WHERE id = ${id}`
  )[0];

const grant = (
  tx: Sql,
  memberId: string,
  source: string,
  plan: string | null,
  actor = 'system',
  admin: string | null = null,
  startsAt: Date | null = null,
) => tx<{ id: string }[]>`
  SELECT grant_entitlement(${memberId}::uuid, ${source}::grant_source_t, NULL, ${plan}::plan_t,
                           ${startsAt}::timestamptz, NULL, 'test_grant', ${actor}::actor_kind_t,
                           ${admin}::uuid)::text AS id`;

describe.skipIf(!ready)('migration 0115: the entitlement service in the database', () => {
  test('rule 4: a system grant raises the role and writes role_history; a revoke lowers it again', async () => {
    const id = await member();
    const result = await as('worker', async (tx) => {
      const [g] = await grant(tx, id, 'subscription', 'gold');
      const raised = await roleOf(tx, id);
      const [history] = await tx<{ to_role: string; reason: string; actor: string }[]>`
        SELECT to_role::text, reason, actor_kind::text AS actor FROM role_history WHERE user_id = ${id}`;
      const [back] = await tx<{ role: string }[]>`
        SELECT revoke_entitlement(${g!.id}::uuid, 'expired')::text AS role`;
      const stored = await roleOf(tx, id);
      const [revoked] = await tx<{ reason: string }[]>`
        SELECT revoke_reason AS reason FROM entitlement_grants WHERE id = ${g!.id}`;
      return { raised, history, back: back!.role, stored, revoked: revoked!.reason };
    });
    expect(result).toEqual({
      raised: { role: 'SUPER', plan: 'gold' },
      history: { to_role: 'SUPER', reason: 'test_grant', actor: 'system' },
      back: 'ACTIVE',
      stored: { role: 'ACTIVE', plan: 'free' },
      revoked: 'expired',
    });
  });

  test('rule 4: no app login writes grants or role history itself', async () => {
    const id = await member();
    for (const login of ['api', 'admin', 'worker'] as const) {
      expect(
        await as(
          login,
          (tx) => tx`INSERT INTO entitlement_grants (user_id, source, plan_code)
                                   VALUES (${id}, 'admin_comp', 'gold')`,
        ),
      ).toBe('42501');
      expect(
        await as(
          login,
          (tx) => tx`INSERT INTO role_history (user_id, to_role, to_plan, reason, actor_kind)
                                   VALUES (${id}, 'SUPER', 'gold', 'x', 'system')`,
        ),
      ).toBe('42501');
      expect(
        await as(
          login,
          (tx) => tx`UPDATE entitlement_grants SET revoked_at = now() WHERE user_id = ${id}`,
        ),
      ).toBe('42501');
      expect(await as(login, (tx) => tx`DELETE FROM role_history WHERE user_id = ${id}`)).toBe(
        '42501',
      );
    }
  });

  test('rule 4: users.role and plan change only inside a definer; other columns as before', async () => {
    const id = await member();
    for (const login of ['admin', 'worker'] as const) {
      expect(await as(login, (tx) => tx`UPDATE users SET role = 'SUPER' WHERE id = ${id}`)).toBe(
        '42501',
      );
      expect(await as(login, (tx) => tx`UPDATE users SET plan = 'gold' WHERE id = ${id}`)).toBe(
        '42501',
      );
      expect(
        await as(login, async (tx) => {
          await tx`UPDATE users SET is_verified = true, role = role WHERE id = ${id}`;
          return 'ok';
        }),
      ).toBe('ok');
    }
    // The definer path writes them.
    expect(
      await as('worker', async (tx) => {
        await tx`SELECT refresh_member_role(${id}::uuid, 'test', 'system')`;
        return 'ok';
      }),
    ).toBe('ok');
  });

  test('GAP-MOD10-22: an admin grants badge, admin_comp and restriction_credit, names itself, nothing else', async () => {
    const id = await member();
    expect(await as('admin', (tx) => grant(tx, id, 'admin_comp', 'premium', 'admin', null))).toBe(
      '22004',
    );
    expect(await as('admin', (tx) => grant(tx, id, 'subscription', 'gold', 'admin', adminId))).toBe(
      '42501',
    );
    expect(await as('admin', (tx) => grant(tx, id, 'trial', 'premium', 'admin', adminId))).toBe(
      '42501',
    );
    const result = await as('admin', async (tx) => {
      await grant(tx, id, 'admin_comp', 'premium', 'admin', adminId);
      const [h] = await tx<{ admin: string; actor: string }[]>`
        SELECT admin_id::text AS admin, actor_kind::text AS actor FROM role_history WHERE user_id = ${id}`;
      const [g] = await tx<{ admin: string }[]>`
        SELECT admin_id::text AS admin FROM entitlement_grants WHERE user_id = ${id}`;
      return { h, g, role: await roleOf(tx, id) };
    });
    expect(result).toEqual({
      h: { admin: adminId, actor: 'admin' },
      g: { admin: adminId },
      role: { role: 'CLASSIC', plan: 'premium' },
    });
    expect(
      await as(
        'admin',
        async (tx) => (await grant(tx, id, 'badge', null, 'admin', adminId)).length,
      ),
    ).toBe(1);
    expect(
      await as(
        'admin',
        async (tx) =>
          (await grant(tx, id, 'restriction_credit', 'premium', 'admin', adminId)).length,
      ),
    ).toBe(1);
    expect(
      await as('worker', (tx) => tx`SELECT refresh_member_role(${id}::uuid, 'x', 'admin')`),
    ).toBe('22004');
    // A replay of a live grant returns before the role refresh: the grant checks the admin itself.
    const start = new Date('2026-11-01T00:00:00Z');
    await owner`INSERT INTO entitlement_grants (user_id, source, plan_code, starts_at, admin_id)
                VALUES (${id}, 'admin_comp', 'premium', ${start}, ${adminId})`;
    expect(
      await as('admin', (tx) => grant(tx, id, 'admin_comp', 'premium', 'admin', null, start)),
    ).toBe('22004');
  });

  test('GAP-MOD10-22: a member never grants and revokes only their own badge grant', async () => {
    const a = await member();
    const b = await member();
    const badgeA = await badgeGrant(a);
    const badgeB = await badgeGrant(b);
    const [comp] = await owner<{ id: string }[]>`
      INSERT INTO entitlement_grants (user_id, source, plan_code) VALUES (${a}, 'admin_comp', 'gold')
      RETURNING id::text`;
    expect(await as('api', (tx) => grant(tx, a, 'subscription', 'gold'), a)).toBe('42501');
    expect(await as('api', (tx) => grant(tx, a, 'subscription', 'gold', 'member'))).toBe('42501');
    expect(await as('api', (tx) => tx`SELECT revoke_entitlement(${badgeB}::uuid, 'x')`, a)).toBe(
      '42501',
    );
    expect(await as('api', (tx) => tx`SELECT revoke_entitlement(${comp!.id}::uuid, 'x')`, a)).toBe(
      '42501',
    );
    // Even a grant already revoked: the answer would otherwise be the other member's role.
    await owner`UPDATE entitlement_grants SET revoked_at = now() WHERE id = ${badgeB}`;
    expect(await as('api', (tx) => tx`SELECT revoke_entitlement(${badgeB}::uuid, 'x')`, a)).toBe(
      '42501',
    );
    expect(
      await as(
        'api',
        async (tx) => {
          await tx`SELECT revoke_entitlement(${badgeA}::uuid, 'withdrawn')`;
          const [g] = await tx<{ revoked: boolean }[]>`
            SELECT revoked_at IS NOT NULL AS revoked FROM entitlement_grants WHERE id = ${badgeA}`;
          return g!.revoked;
        },
        a,
      ),
    ).toBe(true);
  });

  test('0007 guard: the member API with no member context, and a login with no grant, are refused', async () => {
    const id = await member();
    const badge = await badgeGrant(id);
    expect(await as('api', (tx) => grant(tx, id, 'subscription', 'gold'))).toBe('42501');
    expect(await as('api', (tx) => tx`SELECT revoke_entitlement(${badge}::uuid, 'x')`)).toBe(
      '42501',
    );
    expect(await as('api', (tx) => tx`SELECT refresh_member_role(${id}::uuid, 'x')`)).toBe('42501');
    const [execute] = await owner<{ grant: boolean; revoke: boolean }[]>`
      SELECT has_function_privilege('public', 'grant_entitlement(uuid, grant_source_t, uuid, plan_t, timestamptz, timestamptz, text, actor_kind_t, uuid)', 'EXECUTE') AS grant,
             has_function_privilege('public', 'revoke_entitlement(uuid, text, actor_kind_t, uuid)', 'EXECUTE') AS revoke`;
    expect(execute).toEqual({ grant: false, revoke: false });
  });

  test('a replayed grant with the same start returns the same id; a revoke twice changes nothing', async () => {
    const id = await member();
    const start = new Date('2026-12-01T00:00:00Z');
    const result = await as('worker', async (tx) => {
      const [first] = await grant(tx, id, 'subscription', 'premium', 'system', null, start);
      const [again] = await grant(tx, id, 'subscription', 'premium', 'system', null, start);
      const [other] = await grant(tx, id, 'subscription', 'premium');
      const [count] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM entitlement_grants WHERE user_id = ${id}`;
      await tx`SELECT revoke_entitlement(${first!.id}::uuid, 'first')`;
      const [role] = await tx<{ role: string }[]>`
        SELECT revoke_entitlement(${first!.id}::uuid, 'second')::text AS role`;
      const [g] = await tx<{ reason: string }[]>`
        SELECT revoke_reason AS reason FROM entitlement_grants WHERE id = ${first!.id}`;
      return {
        same: first!.id === again!.id,
        distinct: other!.id !== first!.id,
        n: count!.n,
        role: role!.role,
        reason: g!.reason,
      };
    });
    expect(result).toEqual({ same: true, distinct: true, n: 2, role: 'CLASSIC', reason: 'first' });
    expect(
      await as('worker', (tx) => tx`SELECT revoke_entitlement(${crypto.randomUUID()}::uuid, 'x')`),
    ).toBe('P0002');
  });

  test('a revoked grant does not block a new grant with the same key (#499 grace fix)', async () => {
    const id = await member();
    const start = new Date('2026-12-02T00:00:00Z');
    const result = await as('worker', async (tx) => {
      const [first] = await grant(tx, id, 'subscription', 'gold', 'system', null, start);
      await tx`SELECT revoke_entitlement(${first!.id}::uuid, 'grace_ended')`;
      const [again] = await grant(tx, id, 'subscription', 'gold', 'system', null, start);
      const rows = await tx<{ live: boolean }[]>`
        SELECT revoked_at IS NULL AS live FROM entitlement_grants WHERE user_id = ${id}
         ORDER BY created_at, id`;
      return { distinct: again!.id !== first!.id, rows: [...rows], role: await roleOf(tx, id) };
    });
    expect(result).toEqual({
      distinct: true,
      rows: [{ live: false }, { live: true }],
      role: { role: 'SUPER', plan: 'gold' },
    });
  });

  test('PM4: withdraw_verification revokes the badge grant inside the definer', async () => {
    const id = await member();
    const badge = await badgeGrant(id);
    const result = await as(
      'api',
      async (tx) => {
        await tx`SELECT withdraw_verification(${id}::uuid)`;
        const [g] = await tx<{ reason: string }[]>`
          SELECT revoke_reason AS reason FROM entitlement_grants WHERE id = ${badge}`;
        const [u] = await tx<{ role: string; verified: boolean }[]>`
          SELECT role::text AS role, is_verified AS verified FROM users WHERE id = ${id}`;
        return { g, u };
      },
      id,
    );
    expect(result).toEqual({
      g: { reason: 'biometric_consent_withdrawn' },
      u: { role: 'BASIC', verified: false },
    });
  });

  test('rule 18: every statement changing role_entitlements raises the matrix version; no login writes it', async () => {
    const version = async (tx: Sql | typeof owner) =>
      Number(
        (await tx<{ v: string }[]>`SELECT version::text AS v FROM entitlement_matrix_version`)[0]!
          .v,
      );
    try {
      await owner.begin(async (tx) => {
        const before = await version(tx);
        await tx`UPDATE role_entitlements SET value = value WHERE role = 'BASIC'`;
        await tx`UPDATE role_entitlements SET value = value WHERE role = 'BASIC' AND false`;
        expect(await version(tx)).toBe(before + 2);
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    for (const login of ['api', 'admin', 'worker'] as const) {
      expect(await as(login, (tx) => tx`UPDATE entitlement_matrix_version SET version = 1`)).toBe(
        '42501',
      );
    }
    // The admin login's matrix edit (A21) raises it through the definer trigger.
    expect(
      await as('admin', async (tx) => {
        const before = await version(tx);
        await tx`UPDATE role_entitlements SET value = value WHERE role = 'SUPER'`;
        return (await version(tx)) - before;
      }),
    ).toBe(1);
  });
});

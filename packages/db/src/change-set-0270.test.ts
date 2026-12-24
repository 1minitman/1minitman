import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0270_withdraw_verification_reason.sql (P-0967, TRX-742; MOD-06 rule 23):
// withdraw_verification(uuid, text, actor_kind_t, uuid) does PM4's withdrawal with the caller's
// labels, an admin change names its admin, and PM4's own withdraw_verification(uuid) keeps its
// labels. Fixtures are committed by the owner and deleted at the end; each call as the admin login
// runs in a transaction that is rolled back.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  api: process.env.DATABASE_URL,
};
const ready = databaseReady(urls);
const open = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = open(urls.owner);
const adminLogin = open(urls.admin);
const apiLogin = open(urls.api);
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
  await Promise.all([owner.end(), adminLogin.end(), apiLogin.end()]);
});

beforeAll(async () => {
  if (!ready) return;
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0270-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  adminId = row!.id;
});

class Rollback extends Error {}
/** Runs `fn` as a login (the member API in `memberId`'s context), rolled back; its value or code. */
const as = async <T>(
  login: postgres.Sql,
  fn: (tx: Sql) => PromiseLike<T>,
  memberId?: string,
): Promise<T | string> => {
  let value: T | undefined;
  try {
    await login.begin(async (tx) => {
      if (memberId) await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) return (error as { code?: string }).code ?? String(error);
  }
  return value as T;
};

/** A verified ACTIVE member with a live badge grant, committed by the owner. */
const verifiedMember = async () => {
  const id = crypto.randomUUID();
  made.push(id);
  await owner`INSERT INTO users (id, email, first_name, status, role, is_verified, verified_at)
              VALUES (${id}, ${`m0270-${id}@example.invalid`}, 'Synthetic', 'active', 'ACTIVE',
                      true, now())`;
  await owner`INSERT INTO entitlement_grants (user_id, source, grants_verified)
              VALUES (${id}, 'badge', true)`;
  return id;
};

/** What a withdrawal left: the user, the grant's revoke reason, the role history row. */
const afterWithdrawal = (tx: Sql, id: string) => tx<
  {
    role: string;
    verified: boolean;
    revoke_reason: string | null;
    reason: string | null;
    actor: string | null;
    admin_id: string | null;
  }[]
>`
  SELECT u.role::text AS role, u.is_verified AS verified,
         (SELECT g.revoke_reason FROM entitlement_grants g
           WHERE g.user_id = u.id AND g.source = 'badge') AS revoke_reason,
         h.reason, h.actor_kind::text AS actor, h.admin_id::text AS admin_id
    FROM users u
    LEFT JOIN LATERAL (SELECT reason, actor_kind, admin_id FROM role_history r
                        WHERE r.user_id = u.id AND r.to_role = 'BASIC'
                        ORDER BY r.id LIMIT 1) h ON true
   WHERE u.id = ${id}`;

describe.skipIf(!ready)('migration 0270: withdraw_verification with its reason and actor', () => {
  test('a failed forced re-verification: the badge revoked, BASIC, unverified, labelled with the decision and its admin', async () => {
    const id = await verifiedMember();
    const state = await as(adminLogin, async (tx) => {
      await tx`SELECT withdraw_verification(${id}::uuid, 'reverification_not_approved', 'admin', ${adminId}::uuid)`;
      return (await afterWithdrawal(tx, id))[0];
    });
    expect(state).toEqual({
      role: 'BASIC',
      verified: false,
      revoke_reason: 'reverification_not_approved',
      reason: 'reverification_not_approved',
      actor: 'admin',
      admin_id: adminId,
    });
  });

  test('an admin withdrawal must name its admin, and every one its reason (22004)', async () => {
    const id = await verifiedMember();
    expect(
      await as(
        adminLogin,
        (tx) => tx`SELECT withdraw_verification(${id}::uuid, 'x_reason', 'admin', NULL)`,
      ),
    ).toBe('22004');
    expect(
      await as(
        adminLogin,
        (tx) => tx`SELECT withdraw_verification(${id}::uuid, '', 'admin', ${adminId}::uuid)`,
      ),
    ).toBe('22004');
  });

  test('PM4’s withdraw_verification(uuid) keeps its own labels: biometric consent withdrawn, by the member', async () => {
    const id = await verifiedMember();
    // As PM4 runs it: the member API login, in the member's own context (committed; read back
    // as the owner, since the member API reads neither the grants nor the role history).
    await apiLogin.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${id}, true)`;
      await tx`SELECT withdraw_verification(${id}::uuid)`;
    });
    const [state] = await owner.begin((tx) => afterWithdrawal(tx, id));
    expect(state).toEqual({
      role: 'BASIC',
      verified: false,
      revoke_reason: 'biometric_consent_withdrawn',
      reason: 'biometric_consent_withdrawn',
      actor: 'member',
      admin_id: null,
    });
  });
});

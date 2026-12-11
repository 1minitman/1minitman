import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { BREAK_GLASS_ROLE, superAdminRecipients } from './break-glass';
import { createDatabase, type Database } from './client';
import { adminRoles, adminUserRoles, adminUsers } from './schema';
import { databaseReady } from './test-env';
import { type Tx, withAdminTx } from './transactions';

// `superAdminRecipients` (MOD-01-API-09 (c), point 18; reused by MOD-02's config news,
// GAP-MOD02-39) as a typed Drizzle query (MOD-01-API-followup-typed-recipients, P-0210). The raw
// SQL it replaced is kept below as the reference: the typed query must answer exactly as it did,
// in the same order. Every row written here is synthetic and rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

/** The query as it stood before P-0210, word for word. */
const referenceRecipients = async (tx: Tx) =>
  (
    await tx.execute<{ admin_id: string }>(sql`
    SELECT DISTINCT g.admin_id::text AS admin_id
    FROM admin_user_roles g
    JOIN admin_roles r ON r.id = g.role_id AND r.key = ${BREAK_GLASS_ROLE}
    JOIN admin_users u ON u.id = g.admin_id
    WHERE u.status = 'active' AND NOT u.is_break_glass AND g.scope_kind = 'global'
      AND NOT g.is_break_glass AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
    ORDER BY 1`)
  ).map((row) => row.admin_id);

/**
 * The database's one break-glass account (`uq_one_break_glass`), active for this rolled-back
 * transaction. Other suites, run in parallel on the same database, take or make the same row, so
 * this test never makes a second one: it takes the row there, locked until it rolls back, and
 * makes it only when there is none. A row another suite is making at that moment is waited for
 * and taken (`ON CONFLICT … DO NOTHING`), never duplicated.
 */
const breakGlassAccount = async (tx: Tx, run: string): Promise<string> => {
  const take = async () =>
    (
      await tx.execute<{ id: string }>(
        sql`SELECT id::text AS id FROM admin_users WHERE is_break_glass FOR UPDATE`,
      )
    )[0]?.id;
  let id = await take();
  if (!id) {
    const [made] = await tx.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, is_break_glass)
      VALUES (${`synthetic.bg-account.${run}@1minit.com`}, 'Synthetic bg-account', 'bg-account',
        'active', 'synthetic-not-a-real-hash', true)
      ON CONFLICT ((true)) WHERE is_break_glass DO NOTHING
      RETURNING id::text AS id`);
    id = made?.id ?? (await take());
  }
  if (!id) throw new Error('no break-glass account to take or make');
  // Left out for being the break-glass account, not for its status. A live grant it already
  // holds (an activated account) is revoked here, so the test's own grant is its only one
  // (uq_admin_user_role_live).
  await tx.update(adminUsers).set({ status: 'active' }).where(eq(adminUsers.id, id));
  await tx
    .update(adminUserRoles)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(adminUserRoles.adminId, id), isNull(adminUserRoles.revokedAt)));
  return id;
};

class Rollback<T> extends Error {
  constructor(readonly value: T) {
    super('roll back the test rows');
  }
}

describe.skipIf(!ready)('superAdminRecipients, typed', () => {
  let admin: Database;
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  beforeAll(() => {
    admin = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await admin.close();
  });

  /**
   * Two admins who must be told, and one for each rule that leaves an admin out. The two are
   * given ids whose text order is the reverse of their insertion order, so the ordering is seen.
   */
  const seed = async (tx: Tx) => {
    const [superRole] = await tx
      .select({ id: adminRoles.id })
      .from(adminRoles)
      .where(eq(adminRoles.key, BREAK_GLASS_ROLE));
    const [otherRole] = await tx
      .select({ id: adminRoles.id })
      .from(adminRoles)
      .where(ne(adminRoles.key, BREAK_GLASS_ROLE))
      .limit(1);
    const run = crypto.randomUUID().slice(0, 8);
    const user = async (name: string, extra: Partial<typeof adminUsers.$inferInsert> = {}) => {
      const [row] = await tx
        .insert(adminUsers)
        .values({
          email: `synthetic.${name}.${run}@1minit.com`,
          fullName: `Synthetic ${name}`,
          displayName: name,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          ...extra,
        })
        .returning({ id: adminUsers.id });
      return row!.id;
    };
    const grant = (adminId: string, extra: Partial<typeof adminUserRoles.$inferInsert> = {}) =>
      tx.insert(adminUserRoles).values({ adminId, roleId: superRole!.id, ...extra });
    const at = (hours: number) => new Date(Date.now() + hours * 3_600_000);

    const told = {
      later: await user('later', { id: 'f0000000-0000-7000-8000-000000000210' }),
      first: await user('first', { id: '10000000-0000-7000-8000-000000000210' }),
    };
    await grant(told.later);
    await grant(told.first, { expiresAt: at(24) });
    // A second, scoped grant of the same role: still told once.
    await grant(told.first, { scopeKind: 'country', scopeValue: 'NG' });

    const left = {
      suspended: await user('suspended', { status: 'suspended' }),
      breakGlassAccount: await breakGlassAccount(tx, run),
      scopedOnly: await user('scoped'),
      breakGlassGrant: await user('bg-grant'),
      revoked: await user('revoked'),
      expired: await user('expired'),
      otherRole: await user('other-role'),
    };
    await grant(left.suspended);
    await grant(left.breakGlassAccount);
    await grant(left.scopedOnly, { scopeKind: 'own' });
    await grant(left.breakGlassGrant, {
      isBreakGlass: true,
      grantedAt: at(-1),
      expiresAt: at(1),
    });
    await grant(left.revoked, { revokedAt: at(0) });
    await grant(left.expired, {
      grantedAt: at(-2),
      expiresAt: at(-1),
    });
    await tx.insert(adminUserRoles).values({ adminId: left.otherRole, roleId: otherRole!.id });
    return { told, left };
  };

  test('the same admins as the raw SQL: active, live global grant, break-glass left out', async () => {
    const { typed, reference, told, left } = await rolledBack(async (tx) => {
      const ids = await seed(tx);
      return {
        typed: await superAdminRecipients(tx),
        reference: await referenceRecipients(tx),
        ...ids,
      };
    });
    // Compared on this test's own admins: suites running in parallel may commit admins of their
    // own between the two reads.
    const mine = new Set<string>([...Object.values(told), ...Object.values(left)]);
    const own = (ids: string[]) => ids.filter((id) => mine.has(id));
    expect(own(typed)).toEqual(own(reference));
    expect(own(typed)).toEqual([told.first, told.later]);
    for (const id of Object.values(left)) expect(typed).not.toContain(id);
  });

  test('an activated break-glass account (a live break-glass grant) is still left out', async () => {
    const { typed, reference, account, told } = await rolledBack(async (tx) => {
      // The account as `POST /break-glass/activate` leaves it: a live, global, break-glass grant
      // of the role, as another suite may have committed it.
      const account = await breakGlassAccount(tx, crypto.randomUUID().slice(0, 8));
      const [superRole] = await tx
        .select({ id: adminRoles.id })
        .from(adminRoles)
        .where(eq(adminRoles.key, BREAK_GLASS_ROLE));
      await tx.insert(adminUserRoles).values({
        adminId: account,
        roleId: superRole!.id,
        isBreakGlass: true,
        grantedAt: new Date(Date.now() - 3_600_000),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      const ids = await seed(tx);
      return {
        typed: await superAdminRecipients(tx),
        reference: await referenceRecipients(tx),
        account,
        ...ids,
      };
    });
    expect(typed).not.toContain(account);
    const mine = new Set<string>([account, ...Object.values(told)]);
    const own = (ids: string[]) => ids.filter((id) => mine.has(id));
    expect(own(typed)).toEqual(own(reference));
    expect(own(typed)).toEqual([told.first, told.later]);
  });

  test('in the same order as the raw SQL: by id as text, each admin once', async () => {
    const { typed, told } = await rolledBack(async (tx) => {
      const ids = await seed(tx);
      return { typed: await superAdminRecipients(tx), ...ids };
    });
    expect(typed).toEqual([...typed].sort());
    expect(new Set(typed).size).toBe(typed.length);
    // Inserted "later" first; told "first" first.
    expect(typed.indexOf(told.first)).toBeLessThan(typed.indexOf(told.later));
  });
});

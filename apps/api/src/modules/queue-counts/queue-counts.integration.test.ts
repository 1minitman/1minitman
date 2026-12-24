import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';

// MOD-00-ADM-03 (P-0893) on PostgreSQL: `GET /admin/v1/queues/counts`. Every row is synthetic and
// this run's own; other suites' cases may be open in the same database, so each assertion reads
// the change its own rows make (counts before, then after).

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string };
type Count = { queue: string; open: number; overdue: number | null };

const ALL = [
  'badges.review',
  'media.moderate',
  'cases.read',
  'safety.escalations',
  'appeals.decide',
];

describe.skipIf(!url)('A04 queue counts on PostgreSQL (P-0893)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  let global: Who;
  let ghana: Who;
  let own: Who;
  let casesOnly: Who;
  let none: Who;
  let n = 0;

  const makeAdmin = async (
    label: string,
    scope: { kind: string; value?: string },
    permissions: readonly string[],
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_qc_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A04 queue counts test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
      }
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `qc.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Reviewer',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId: role!.id,
        scopeKind: scope.kind as 'global',
        ...(scope.value ? { scopeValue: scope.value } : {}),
      });
      await tx.insert(adminMfaFactors).values({
        adminId: user!.id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return user!.id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    admins.push(adminId);
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  const member = async (country: string) => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, country) VALUES (${`qc.${run}.${n}@example.test`}, ${country})
      RETURNING id::text AS id`);
    members.push(row!.id);
    return row!.id;
  };

  /** An A14 report case in `country`, due in `dueHours` (negative: overdue), maybe claimed. */
  const reportCase = async (country: string, dueHours: number, claimedBy: string | null = null) => {
    const userId = await member(country);
    await database.db.execute(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    sla_due_at, status, claimed_by, claimed_at)
      VALUES ('report', ${userId}::uuid, 'reports', ${crypto.randomUUID()}::uuid, ${country},
              now() + make_interval(hours => ${dueHours}),
              ${claimedBy ? 'claimed' : 'queued'}::case_status_t,
              ${claimedBy}::uuid, ${claimedBy ? sql`now()` : sql`NULL`})`);
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    global = await makeAdmin('global', { kind: 'global' }, ALL);
    ghana = await makeAdmin('ghana', { kind: 'country', value: 'GH' }, ['cases.read']);
    own = await makeAdmin('own', { kind: 'own' }, ['cases.read']);
    casesOnly = await makeAdmin('cases', { kind: 'global' }, ['cases.read']);
    none = await makeAdmin('none', { kind: 'global' }, ['audit.read']);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        queueCounts: {
          database,
          scopesOf: (adminId: string, permission: string) =>
            adminScopes(database, adminId, permission),
          appealSlaHours: () => Promise.resolve(48),
        },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM moderation_cases WHERE subject_user_id = ANY(${ids})`);
          await tx.execute(sql`DELETE FROM users WHERE id = ANY(${ids})`);
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          await tx
            .update(adminSessions)
            .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
            .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
        }),
      url,
    );
    await database.close();
  });

  const counts = async (who: Who) => {
    const res = await app.request('/admin/v1/queues/counts', {
      headers: { cookie: who.cookie, 'cf-connecting-ip': '203.0.113.9' },
    });
    return {
      status: res.status,
      items: res.ok ? ((await res.json()) as { items: Count[] }).items : [],
    };
  };
  const cases = async (who: Who) =>
    (await counts(who)).items.find((item) => item.queue === 'cases')!;

  test('every queue the admin may read, in A04 order; the safety desk has no overdue', async () => {
    const { status, items } = await counts(global);
    expect(status).toBe(200);
    expect(items.map((item) => item.queue)).toEqual([
      'badges',
      'media',
      'cases',
      'escalations',
      'appeals',
    ]);
    for (const item of items) {
      expect(item.open).toBeGreaterThanOrEqual(0);
      if (item.queue === 'escalations') expect(item.overdue).toBeNull();
      else expect(item.overdue).toBeGreaterThanOrEqual(0);
    }
  });

  test('a queue whose permission the admin lacks is left out; none of them is 403', async () => {
    expect((await counts(casesOnly)).items.map((item) => item.queue)).toEqual(['cases']);
    expect((await counts(none)).status).toBe(403);
  });

  test('open and overdue, in scope: country, own, and a decided case not counted', async () => {
    const before = {
      global: await cases(global),
      ghana: await cases(ghana),
      own: await cases(own),
    };
    await reportCase('GH', 24);
    await reportCase('GH', -1);
    await reportCase('NG', -2);
    await reportCase('NG', 24, own.adminId);
    // A decided case is not open.
    const userId = await member('GH');
    await database.db.execute(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    sla_due_at, status, decided_at, decision)
      VALUES ('report', ${userId}::uuid, 'reports', ${crypto.randomUUID()}::uuid, 'GH',
              now() - interval '3 hours', 'decided', now(), 'dismiss')`);
    const after = {
      global: await cases(global),
      ghana: await cases(ghana),
      own: await cases(own),
    };
    expect(after.global.open - before.global.open).toBe(4);
    expect(after.global.overdue! - before.global.overdue!).toBe(2);
    // Ghana sees its two, one overdue; never Nigeria's.
    expect(after.ghana.open - before.ghana.open).toBe(2);
    expect(after.ghana.overdue! - before.ghana.overdue!).toBe(1);
    // Own sees only the case it holds.
    expect(after.own.open - before.own.open).toBe(1);
    expect(after.own.overdue! - before.own.overdue!).toBe(0);
  });
});

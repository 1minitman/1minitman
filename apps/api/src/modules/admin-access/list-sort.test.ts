import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { createApp } from '../../app';
import { randomBytes } from 'node:crypto';
import { createAdminGuards } from '../../platform/auth';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, createMemorySignInState, type AdminAccess } from './index';
import { sessionCookie } from './infrastructure/session-cookie';

// MOD-01-API-followup-list-sort-form (TRX-124): every MOD-01 admin list takes `sort` as
// `field:direction` [ADM §1.4]. The bare field stays an alias of the default direction, and a
// cursor issued under the bare name keeps paging, so a console written before the change works.
// MOD-01-API-followup-sort-form (P-0306) brings the other five lists to the same form: the
// security alerts move from `created_at` to `created_at:desc` (their old cursors keep paging);
// the audit log, exports, admins and devices already sorted `field:direction` and now take the
// bare field too. Those four never issued a bare-name cursor, so one is refused.

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('admin list sorts as field:direction', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  let roleId = '';
  let adminId = '';
  let cookie = '';

  const lists = [
    {
      path: '/admin-sessions',
      list: 'admin.sessions',
      field: 'created_at',
      id: 'uuid',
      formerly: true,
    },
    {
      path: '/admin-login-attempts',
      list: 'admin.login_attempts',
      field: 'created_at',
      id: 'bigint',
      formerly: true,
    },
    {
      path: '/approvals',
      list: 'admin.approvals',
      field: 'requested_at',
      id: 'uuid',
      formerly: true,
      // #234 declares both directions of both approval sorts, so no `field:asc` is undeclared here.
      undeclared: 'requested_at:sideways',
    },
    { path: '/grants', list: 'admin.grants', field: 'granted_at', id: 'uuid', formerly: true },
    {
      path: '/security-alerts',
      list: 'admin.security_alerts',
      field: 'created_at',
      id: 'uuid',
      formerly: true,
    },
    {
      path: '/audit',
      list: 'admin.audit',
      field: 'created_at',
      id: 'bigint',
      formerly: false,
      // Both directions are declared; the date range is required.
      undeclared: 'created_at:sideways',
      range: true,
    },
    { path: '/exports', list: 'admin.exports', field: 'created_at', id: 'uuid', formerly: false },
    {
      path: '/admins',
      list: 'admin.admins',
      field: 'created_at',
      id: 'uuid',
      formerly: false,
      // The second sort: its bare field is an alias of its own listed direction.
      also: 'display_name:asc',
    },
    {
      path: '/admin-devices',
      list: 'admin.devices',
      field: 'registered_at',
      id: 'uuid',
      formerly: false,
    },
  ] as const;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    // The session and login-attempt lists mount with the sign-in routes.
    access = createAdminAccess({
      appEnv: 'local',
      database,
      signIn: {
        state: createMemorySignInState(),
        cipher: createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32)))),
        passkeys: null,
        breach: { isBreached: () => Promise.resolve(false) },
      },
    });
    await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({ key: `a_sorts_${letters}`, name: 'Test sorts', description: 'list sort test' })
        .returning({ id: adminRoles.id });
      roleId = role?.id ?? '';
      for (const permissionKey of [
        'admins.manage',
        'admins.read',
        'audit.read',
        'roles.read',
        'approvals.read',
      ]) {
        await tx.insert(adminRolePermissions).values({ roleId, permissionKey });
      }
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `sorts.${run}@1minit.com`,
          fullName: 'Synthetic Sort Admin',
          displayName: `sorts ${letters}`,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      adminId = user?.id ?? '';
      await tx.insert(adminUserRoles).values({ adminId, roleId });
      await tx.insert(adminMfaFactors).values({
        adminId,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
    });
    cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: {
          readMe: access.readMe,
          signIn: access.signIn!,
          approvals: access.approvals,
          rbac: access.rbac,
          auditLog: access.auditLog,
          exports: access.exports,
          adminDirectory: access.adminDirectory,
          adminDevices: access.adminDevices,
        },
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminUserRoles).where(eq(adminUserRoles.roleId, roleId));
      await tx.delete(adminRolePermissions).where(eq(adminRolePermissions.roleId, roleId));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, [roleId]));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  /** The audit log answers only inside a date range: the last day, up to an hour ahead. */
  const range = () =>
    `&from=${new Date(Date.now() - 86_400_000).toISOString()}&to=${new Date(Date.now() + 3_600_000).toISOString()}`;

  const get = (path: string) =>
    app.request(`/admin/v1${path}`, {
      headers: { cookie, 'cf-connecting-ip': '203.0.113.14' },
    });

  type Page = { items: { id: string }[]; next_cursor: string | null };
  const ids = async (path: string) => {
    const res = await get(path);
    expect(res.status).toBe(200);
    return ((await res.json()) as Page).items.map((item) => item.id);
  };

  /** A cursor as the API issues it, positioned one hour ahead so the page is the newest rows. */
  const cursor = (list: string, sort: string, id: 'uuid' | 'bigint') =>
    Buffer.from(
      JSON.stringify({
        v: 1,
        l: list,
        s: sort,
        t: 'n',
        k: String(BigInt(Date.now() + 3_600_000) * 1000n),
        i: id === 'bigint' ? '9007199254740993' : 'ffffffff-ffff-7fff-bfff-ffffffffffff',
      }),
    ).toString('base64url');

  const sortError = async (path: string, name: 'sort' | 'cursor') => {
    const res = await get(path);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { reason: string; errors?: { path: string }[] };
    expect(body.reason).toBe('validation');
    expect((body.errors ?? []).map((error) => error.path)).toContain(name);
  };

  for (const route of lists) {
    const { list, field, id, formerly } = route;
    const path = (query: string) =>
      `${route.path}?${query}${'range' in route && route.range ? range() : ''}`;
    const undeclared = 'undeclared' in route ? route.undeclared : `${field}:asc`;
    test(`${route.path}: field:desc, the bare alias and no sort return the same page`, async () => {
      const directed = await ids(path(`limit=25&sort=${field}:desc`));
      expect(await ids(path(`limit=25&sort=${field}`))).toEqual(directed);
      expect(await ids(path('limit=25'))).toEqual(directed);
      if (route.path === '/admin-sessions' || route.path === '/admins') {
        expect(directed.length).toBeGreaterThan(0);
      }
    });

    if ('also' in route) {
      const other = route.also;
      test(`${route.path}: the bare ${other.split(':')[0]} is an alias of ${other}`, async () => {
        const directed = await ids(path(`limit=25&sort=${other}`));
        expect(directed.length).toBeGreaterThan(0);
        expect(await ids(path(`limit=25&sort=${other.split(':')[0]}`))).toEqual(directed);
      });
    }

    test(`${route.path}: an undeclared direction or field is a 422 on sort`, async () => {
      await sortError(path(`sort=${undeclared}`), 'sort');
      await sortError(path('sort=password_hash:desc'), 'sort');
    });

    test(`${route.path}: a cursor of the directed sort pages under either form, another sort's does not`, async () => {
      const at = cursor(list, `${field}:desc`, id);
      const directed = await ids(path(`limit=25&sort=${field}:desc&cursor=${at}`));
      expect(await ids(path(`limit=25&sort=${field}&cursor=${at}`))).toEqual(directed);
      await sortError(path(`limit=25&cursor=${cursor(list, `${field}:asc`, id)}`), 'cursor');
    });

    if (formerly) {
      test(`${route.path}: a cursor issued under the bare name still pages`, async () => {
        const directed = await ids(
          path(`limit=25&sort=${field}:desc&cursor=${cursor(list, `${field}:desc`, id)}`),
        );
        expect(await ids(path(`limit=25&sort=${field}&cursor=${cursor(list, field, id)}`))).toEqual(
          directed,
        );
        expect(await ids(path(`limit=25&cursor=${cursor(list, field, id)}`))).toEqual(directed);
      });
    } else {
      test(`${route.path}: no bare-name cursor was ever issued, so one is refused`, async () => {
        await sortError(path(`limit=25&cursor=${cursor(list, field, id)}`), 'cursor');
      });
    }
  }
});

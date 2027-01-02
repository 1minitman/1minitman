import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AdminNetworkEdgeTraffic } from '@1minitman/contracts';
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
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createTrafficStore } from '../network-traffic';
import {
  createEdgeTrafficReads,
  EdgeTrafficUnavailableError,
  OTHER,
  placeholderEdgeTrafficReader,
  type EdgeTrafficReader,
  type EdgeTrafficReads,
} from './index';

// GAP-MOD17-02 on PostgreSQL (P-1474; TRX-089): GET /admin/v1/network/edge-traffic through the
// app on the admin login: `network.read`, the range against `network.max_range_days`, paths mapped
// to this app's own routes (never a raw path), the placeholder's sample marked, and a 503 when
// Cloudflare cannot be read. Every admin and role made here is removed afterwards.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(adminUrl);
const DAY = 86_400_000;

describe.skipIf(!ready)('edge traffic on PostgreSQL (GAP-MOD17-02)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  /** The route's reads, swapped per test. */
  let edge: EdgeTrafficReads;
  let reader: Cookie;
  let outsider: Cookie;
  type Cookie = string;
  const routePaths = () =>
    app.routes.filter((route) => route.method !== 'ALL').map((route) => route.path);

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${name}_${letters}`,
          name: `Test ${name}`,
          description: 'Edge traffic test',
        })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (label: string, roleId: string): Promise<Cookie> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `edge.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Network Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
      await tx.insert(adminMfaFactors).values({
        adminId: id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return id;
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
    admins.push(adminId);
    return (
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? ''
    );
  };

  const traffic = async (query: string, cookie: Cookie = reader) => {
    const res = await app.request(`/admin/v1/network/edge-traffic?${query}`, {
      headers: { cookie, 'cf-connecting-ip': '203.0.113.9' },
    });
    return { status: res.status, body: (await res.json()) as AdminNetworkEdgeTraffic };
  };
  const range = (days: number) => {
    const to = new Date();
    return `from=${new Date(to.getTime() - days * DAY).toISOString()}&to=${to.toISOString()}`;
  };

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    reader = await makeAdmin('reader', await role('edgeread', ['network.read']));
    outsider = await makeAdmin('outsider', await role('edgenone', ['jobs.read']));
    edge = createEdgeTrafficReads({ reader: placeholderEdgeTrafficReader('local'), routePaths });
    const base = testAppDeps();
    const store = createTrafficStore(database);
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        networkEdge: {
          reads: { read: (q) => edge.read(q) },
          maxRangeDays: () => store.maxRangeDays(),
        },
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  test("network.read: the placeholder sample, marked sample, its paths mapped to this app's routes", async () => {
    edge = createEdgeTrafficReads({ reader: placeholderEdgeTrafficReader('local'), routePaths });
    const { status, body } = await traffic(`${range(1)}&group_by=path`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ group_by: 'path', sample: true });
    const known = new Set([...routePaths(), OTHER]);
    for (const row of body.rows) expect(known.has(row.key)).toBe(true);
    expect(body.rows.map((row) => row.key)).toContain('/health');
    expect(JSON.stringify(body)).not.toContain('wp-login');
    // Countries by default.
    expect((await traffic(range(1))).body).toMatchObject({ group_by: 'country', sample: true });
  });

  test('without network.read: 403, and Cloudflare is not asked', async () => {
    let asked = 0;
    const counting: EdgeTrafficReader = {
      edgeTraffic: async () => ((asked += 1), { sample: false, rows: [] }),
    };
    edge = createEdgeTrafficReads({ reader: counting, routePaths });
    expect((await traffic(range(1), outsider)).status).toBe(403);
    expect(asked).toBe(0);
  });

  test('a range wider than network.max_range_days, or ending before it starts, is a 422 before Cloudflare is asked', async () => {
    let asked = 0;
    const counting: EdgeTrafficReader = {
      edgeTraffic: async () => ((asked += 1), { sample: false, rows: [] }),
    };
    edge = createEdgeTrafficReads({ reader: counting, routePaths });
    const maxDays = (await createTrafficStore(database).maxRangeDays()) ?? 0;
    expect(maxDays).toBeGreaterThan(0);
    expect((await traffic(range(maxDays + 1))).status).toBe(422);
    const now = new Date().toISOString();
    expect((await traffic(`from=${now}&to=${now}`)).status).toBe(422);
    expect(asked).toBe(0);
  });

  test('Cloudflare not configured or unreachable: 503', async () => {
    edge = createEdgeTrafficReads({
      reader: placeholderEdgeTrafficReader('production'),
      routePaths,
    });
    expect((await traffic(range(1))).status).toBe(503);
    edge = createEdgeTrafficReads({
      reader: { edgeTraffic: () => Promise.reject(new EdgeTrafficUnavailableError('unreachable')) },
      routePaths,
    });
    expect((await traffic(range(1))).status).toBe(503);
  });
});

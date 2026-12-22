import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest, withSharedTablesLock } from '@1minitman/db/test-support';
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
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createTrafficStore } from './index';

// MOD-17-API-03a on PostgreSQL (P-0844, TRX-618): the rollups, samples and top reads through the
// app on the admin login. Plan §3.2 and §4.1 and rule 10, each named in a test title. This run's
// rows sit in a window of their own in 2025 (no other suite writes there) and carry this run's
// route key; every row is removed afterwards.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(adminUrl);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe.skipIf(!ready)('network reads on PostgreSQL (MOD-17-API-03a)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const route = `test.p0844.${run}`;
  const other = `${route}.b`;
  // A day of 2025 of this run's own, at 10:00 UTC.
  const base = Date.UTC(2025, 0, 1) + (Number(run) % 300) * DAY + 10 * HOUR;
  const at = (ms: number) => new Date(base + ms).toISOString();
  // A third octet of 192.0.2.0/24 and 198.51.100.0/24's neighbours is enough: keys are prefixes.
  const third = Number(run) % 200;
  const admins: string[] = [];
  const roleIds: string[] = [];

  interface Who {
    cookie: string;
  }
  let reader: Who;
  let outsider: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'traffic test' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (label: string, roleId: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `traffic.${label}.${run}@1minit.com`,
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
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE admin_sessions SET reauth_at = now(), ip = '203.0.113.9'::inet
                      WHERE id = ${issued.sessionId}::uuid`),
    );
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { cookie };
  };

  const get = (path: string, who: Who = reader) =>
    app.request(`/admin/v1${path}`, {
      headers: { cookie: who.cookie, 'cf-connecting-ip': '203.0.113.9' },
    });
  const body = async (res: Response) => (await res.json()) as Record<string, unknown>;
  const range = (from: number, to: number) =>
    `from=${encodeURIComponent(at(from))}&to=${encodeURIComponent(at(to))}`;

  /** One route rollup row of this run. */
  const rollup = (
    ms: number,
    row: {
      route?: string;
      platform: string;
      status: number;
      requests: number;
      errors?: number;
      p50: number;
      p95: number;
    },
  ) => sql`(${at(ms)}::timestamptz, ${row.route ?? route}, 'GET', ${row.status}, ${row.platform}, 'NG',
             ${row.requests}, ${row.errors ?? 0}, 0, ${row.p50}, ${row.p95}, ${row.p95})`;

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    reader = await makeAdmin('reader', await role('reader', ['network.read']));
    outsider = await makeAdmin('outsider', await role('outsider', ['security.incidents']));
    const baseDeps = testAppDeps();
    app = createApp({
      ...baseDeps,
      surfaces: {
        ...baseDeps.surfaces,
        auth: { ...baseDeps.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        networkTraffic: createTrafficStore(database),
      },
    });

    await withAdminTx(database, async (tx) => {
      await tx.execute(sql`
        INSERT INTO api_request_rollups (bucket_start, route_key, method, status_class, platform,
                                         country, requests, errors, rate_limited, p50_ms, p95_ms, p99_ms)
        VALUES ${sql.join(
          [
            rollup(0, { platform: 'ios', status: 2, requests: 10, p50: 100, p95: 300 }),
            rollup(MIN, { platform: 'ios', status: 2, requests: 30, p50: 200, p95: 400 }),
            rollup(MIN, {
              platform: 'android',
              status: 5,
              requests: 5,
              errors: 5,
              p50: 900,
              p95: 950,
            }),
            rollup(61 * MIN, {
              route: other,
              platform: 'ios',
              status: 2,
              requests: 7,
              p50: 50,
              p95: 60,
            }),
            rollup(2 * DAY, { platform: 'ios', status: 2, requests: 4, p50: 10, p95: 20 }),
          ],
          sql`, `,
        )}`);
      // 27 samples on two prefixes, a second apart.
      for (let i = 0; i < 27; i += 1) {
        const prefix = i < 20 ? `192.0.${third}.0/24` : `198.51.${third}.0/24`;
        await tx.execute(sql`
          INSERT INTO api_request_samples (at, request_id, route_key, method, status, latency_ms,
                                           user_hash, ip_prefix, platform, country)
          VALUES (${at(i * 1000)}::timestamptz, ${`req-${run}-${i}`}, ${route}, 'GET',
                  ${i % 5 === 0 ? 503 : 200}, 40, decode(repeat('a', 64), 'hex')::sha256_hash, ${prefix}::cidr, 'ios', 'NG')`);
      }
      // IP rollups: three prefixes, the busiest with two risky addresses inside it.
      for (const [prefix, requests, asn] of [
        [`192.0.${third}.0/24`, 50, 64500],
        [`198.51.${third}.0/24`, 30, 64501],
        [`203.0.${third}.0/24`, 10, 64500],
      ] as const) {
        await tx.execute(sql`
          INSERT INTO api_request_ip_rollups (bucket_start, ip_prefix, asn, country, route_key,
                                              user_agent_family, requests, errors, status_4xx)
          VALUES (${at(0)}::timestamptz, ${prefix}::cidr, ${asn}, 'NG', ${route}, 'okhttp',
                  ${requests}, 1, 2)`);
      }
      await tx.execute(sql`
        INSERT INTO risk_ips (ip, asn, is_vpn, is_hosting, risk_score)
        VALUES (${`192.0.${third}.7`}::inet, 64500, true, false, 0.8),
               (${`192.0.${third}.9`}::inet, 64500, false, true, 0.3)
        ON CONFLICT (ip) DO NOTHING`);
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(
            sql`DELETE FROM api_request_rollups WHERE route_key IN (${route}, ${other})`,
          );
          await tx.execute(sql`DELETE FROM api_request_samples WHERE route_key = ${route}`);
          await tx.execute(sql`DELETE FROM api_request_ip_rollups WHERE route_key = ${route}`);
          await tx.execute(
            sql`DELETE FROM risk_ips WHERE ip IN (${`192.0.${third}.7`}::inet, ${`192.0.${third}.9`}::inet)`,
          );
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
      adminUrl,
    );
    await database.close();
  });

  test('§4.1: rollups over an hour are minute buckets whose totals equal the table; latency merges as weighted p50 and highest p95', async () => {
    const res = await get(`/network/rollups?${range(0, HOUR)}&route_key=${route}`);
    expect(res.status).toBe(200);
    const out = await body(res);
    expect(out.bucket).toBe('minute');
    expect(out.series).toEqual([
      expect.objectContaining({
        bucket_start: at(0),
        group: null,
        requests: 10,
        p50_ms: 100,
        p95_ms: 300,
      }),
      // Two rows of one minute: requests summed; p50 (200×30 + 900×5) / 35 = 300; p95 the higher.
      expect.objectContaining({
        bucket_start: at(MIN),
        requests: 35,
        errors: 5,
        p50_ms: 300,
        p95_ms: 950,
      }),
    ]);
    const [table] = (await database.db.execute(sql`
      SELECT sum(requests)::int AS requests, sum(errors)::int AS errors FROM api_request_rollups
       WHERE route_key = ${route} AND bucket_start >= ${at(0)}::timestamptz
         AND bucket_start < ${at(HOUR)}::timestamptz`)) as unknown as {
      requests: number;
      errors: number;
    }[];
    expect(out.totals).toEqual([expect.objectContaining({ group: null, ...table })]);
  });

  test('§3.2: a two-day range is read by the hour and a ten-day range by the day; group_by splits the totals, busiest first', async () => {
    const hours = await body(await get(`/network/rollups?${range(0, 2 * DAY)}&group_by=route`));
    expect(hours.bucket).toBe('hour');
    expect(
      (hours.totals as { group: string }[]).filter((t) => [route, other].includes(t.group)),
    ).toEqual([
      expect.objectContaining({ group: route, requests: 45 }),
      expect.objectContaining({ group: other, requests: 7 }),
    ]);
    const days = await body(
      await get(`/network/rollups?${range(0, 10 * DAY)}&route_key=${route}&group_by=platform`),
    );
    expect(days.bucket).toBe('day');
    expect(days.totals).toEqual([
      expect.objectContaining({ group: 'ios', requests: 44 }),
      expect.objectContaining({ group: 'android', requests: 5 }),
    ]);
  });

  test('§4.1: a range wider than network.max_range_days, or ending before it starts, is 422 out_of_range; with the setting missing, 503', async () => {
    const wide = await get(`/network/rollups?${range(0, 40 * DAY)}`);
    expect(wide.status).toBe(422);
    expect(JSON.stringify(await wide.json())).toContain('out_of_range');
    expect((await get(`/network/top?dimension=asn&${range(HOUR, 0)}`)).status).toBe(422);
    await withRemoteConfigForTest({ 'network.max_range_days': 50 }, async () => {
      expect((await get(`/network/rollups?${range(0, 40 * DAY)}`)).status).toBe(200);
    });
    await withRemoteConfigForTest({ 'network.max_range_days': null }, async () => {
      expect((await get(`/network/samples?${range(0, HOUR)}`)).status).toBe(503);
    });
  });

  test('rule 1: each read needs network.read', async () => {
    for (const path of [
      `/network/rollups?${range(0, HOUR)}`,
      `/network/samples?${range(0, HOUR)}`,
      `/network/top?dimension=route&${range(0, HOUR)}`,
    ]) {
      expect((await get(path, outsider)).status).toBe(403);
    }
  });

  test('rule 10: samples are newest first, paged by cursor, filtered by prefix, and carry prefixes only, never a member hash', async () => {
    const first = await body(
      await get(`/network/samples?${range(0, HOUR)}&route_key=${route}&limit=25`),
    );
    const items = first.items as Record<string, unknown>[];
    expect(items).toHaveLength(25);
    expect(items[0]!.at).toBe(at(26_000));
    expect(first.has_more).toBe(true);
    for (const item of items) {
      expect(Object.keys(item)).not.toContain('user_hash');
      expect(String(item.ip_prefix)).toMatch(/\/24$/);
    }
    const second = await body(
      await get(
        `/network/samples?${range(0, HOUR)}&route_key=${route}&limit=25&cursor=${encodeURIComponent(String(first.next_cursor))}`,
      ),
    );
    expect((second.items as { at: string }[]).map((s) => s.at)).toEqual([at(1000), at(0)]);
    expect(second.has_more).toBe(false);

    const narrowed = await body(
      await get(
        `/network/samples?${range(0, HOUR)}&ip_prefix=${encodeURIComponent(`198.51.${third}.0/24`)}`,
      ),
    );
    expect((narrowed.items as unknown[]).length).toBe(7);
    const fives = await body(
      await get(`/network/samples?${range(0, HOUR)}&route_key=${route}&status_class=5`),
    );
    expect((fives.items as { status: number }[]).map((s) => s.status)).toEqual(Array(6).fill(503));
    for (const bad of [`192.0.${third}.7/32`, 'not-a-network']) {
      const res = await get(
        `/network/samples?${range(0, HOUR)}&ip_prefix=${encodeURIComponent(bad)}`,
      );
      expect(res.status).toBe(422);
    }
  });

  test('§4.1: top by IP prefix is most requests first with risk_ips inside each prefix; by ASN it sums across prefixes; by route it carries no risk', async () => {
    const byPrefix = await body(await get(`/network/top?dimension=ip_prefix&${range(0, HOUR)}`));
    const mine = (byPrefix.items as { key: string }[]).filter((i) =>
      i.key.endsWith(`.${third}.0/24`),
    );
    expect(mine).toEqual([
      expect.objectContaining({
        key: `192.0.${third}.0/24`,
        requests: 50,
        status_4xx: 2,
        risk: { risky_ips: 2, max_risk_score: 0.8, any_vpn: true, any_hosting: true },
      }),
      expect.objectContaining({
        key: `198.51.${third}.0/24`,
        requests: 30,
        risk: { risky_ips: 0, max_risk_score: null, any_vpn: false, any_hosting: false },
      }),
      expect.objectContaining({ key: `203.0.${third}.0/24`, requests: 10 }),
    ]);
    const byAsn = await body(await get(`/network/top?dimension=asn&${range(0, HOUR)}`));
    expect((byAsn.items as { key: string }[]).find((i) => i.key === '64500')).toEqual(
      expect.objectContaining({ requests: 60, risk: expect.objectContaining({ risky_ips: 2 }) }),
    );
    const byRoute = await body(await get(`/network/top?dimension=route&${range(0, HOUR)}`));
    expect((byRoute.items as { key: string }[]).find((i) => i.key === route)).toEqual(
      expect.objectContaining({ requests: 90, risk: null }),
    );
    expect((byRoute.items as unknown[]).length).toBeLessThanOrEqual(20);
  });
});

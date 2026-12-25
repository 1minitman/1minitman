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
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createInstallsImport } from '../analytics-admin';
import { postgresAnalyticsReports } from './index';

// A34 saved reports and schedules on PostgreSQL (MOD-18-API-05, P-0955; MOD-18 plan §4.1, rules 11
// and 18–20). Every report is this run's own admins' and removed after with its schedules; the
// audit rows stay (append-only). Paths are written whole, as the contract freeze reads them.

type Json = Record<string, unknown>;
type Who = { adminId: string; cookie: string };

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('A34 saved reports and schedules on PostgreSQL (P-0955)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  let owner: Who;
  let colleague: Who;
  let scheduler: Who;
  let exporter: Who;
  let countryExporter: Who;
  let sharedRole = '';

  const makeAdmin = async (
    label: string,
    permissions: string[],
    scope: { kind: 'global' | 'country'; value?: string } = { kind: 'global' },
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_reports_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A34 test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `a34.${label}.${run}@1minit.com`,
          fullName: 'Synthetic A34',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId: role!.id,
        scopeKind: scope.kind,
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
    admins.push(adminId);
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    access = createAdminAccess({ appEnv: 'local', database });
    owner = await makeAdmin('owner', ['analytics.read', 'analytics.reports.manage']);
    colleague = await makeAdmin('colleague', ['analytics.read', 'analytics.reports.manage']);
    scheduler = await makeAdmin('scheduler', ['analytics.read', 'analytics.schedules.manage']);
    exporter = await makeAdmin('exporter', ['analytics.read', 'analytics.export']);
    countryExporter = await makeAdmin('ngexporter', ['analytics.read', 'analytics.export'], {
      kind: 'country',
      value: 'NG',
    });
    // The colleague's role is the one the owner shares with.
    sharedRole = roleIds[1]!;
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        analyticsReports: postgresAnalyticsReports(database),
        installsImport: createInstallsImport(database),
        analyticsScopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(
            sql`DELETE FROM store_installs_daily WHERE campaign LIKE ${`p0980-${run}%`}`,
          );
          await tx.execute(
            sql`DELETE FROM analytics_saved_reports
                 WHERE owner_admin_id = ANY(${`{${admins.join(',')}}`}::uuid[])`,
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
      url,
    );
    await database.close();
  });

  const call = (who: Who, method: string, path: string, payload?: Json) =>
    app.request(path, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const ok = async (res: Response, status = 200) => {
    if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(await res.json())}`);
    return status === 204 ? ({} as Json) : json(res);
  };
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);
  const reason = 'the weekly safety numbers for the country leads';
  const range = { from: '2026-12-01', to: '2026-12-07' };
  let n = 0;
  const report = async (who: Who, extra: Json = {}) => {
    n += 1;
    return (await ok(
      await call(who, 'POST', '/admin/v1/analytics/reports', {
        name: `Report ${run} ${n}`,
        tab: 'safety',
        query: { ...range, country: 'NG' },
        ...extra,
      }),
      201,
    )) as Json & { id: string };
  };

  // P-0994 (TRX-769): edits and deletes take an Idempotency-Key; without one, nothing runs.
  test('report and schedule edits and deletes: without an Idempotency-Key each is 400 (P-0994)', async () => {
    const id = crypto.randomUUID();
    for (const [who, method, path] of [
      [owner, 'PATCH', `/admin/v1/analytics/reports/${id}`],
      [owner, 'DELETE', `/admin/v1/analytics/reports/${id}`],
      [scheduler, 'PATCH', `/admin/v1/analytics/schedules/${id}`],
      [scheduler, 'DELETE', `/admin/v1/analytics/schedules/${id}`],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: {
          cookie: who.cookie,
          'cf-connecting-ip': '203.0.113.9',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason }),
      });
      expect([method, path, res.status]).toEqual([method, path, 400]);
      expect(((await res.json()) as Json).reason).toBe('idempotency_key_required');
    }
  });

  test('reports: the tab’s filters only (rule 11: a member id or another field refused); shared with a role; a duplicate name 409; owner-only edits; an open sets last_opened_at; audited', async () => {
    const bad = async (query: Json, tab = 'safety') => {
      const res = await call(owner, 'POST', '/admin/v1/analytics/reports', {
        name: `Bad ${run}`,
        tab,
        query,
      });
      return [res.status, ((await json(res)).errors as Json[]).map((e) => e.path)];
    };
    expect(await bad({ ...range, user_id: crypto.randomUUID() })).toEqual([422, ['query.user_id']]);
    expect(await bad({ ...range, member_id: 'x' }, 'markets')).toEqual([422, ['query.member_id']]);
    expect(await bad({ from: '2026-01-01', to: '2026-12-01' })).toEqual([422, ['query.to']]);
    const r = await report(owner, { shared_role_id: sharedRole });
    expect(r).toMatchObject({
      tab: 'safety',
      mine: true,
      shared_role_id: sharedRole,
      last_opened_at: null,
    });
    expect(
      (
        await call(owner, 'POST', '/admin/v1/analytics/reports', {
          name: r.name,
          tab: 'funnel',
          query: range,
        })
      ).status,
    ).toBe(409);
    // The colleague holds the shared role: reads it, cannot change it.
    const seen = await ok(await call(colleague, 'GET', '/admin/v1/analytics/reports'));
    expect((seen.items as Json[]).find((x) => x.id === r.id)).toMatchObject({ mine: false });
    const opened = await ok(await call(colleague, 'GET', `/admin/v1/analytics/reports/${r.id}`));
    expect(typeof opened.last_opened_at).toBe('string');
    expect(
      (await call(colleague, 'PATCH', `/admin/v1/analytics/reports/${r.id}`, { name: 'Mine now' }))
        .status,
    ).toBe(404);
    expect((await call(colleague, 'DELETE', `/admin/v1/analytics/reports/${r.id}`)).status).toBe(
      404,
    );
    // A private report of the owner is not the colleague's to read.
    const own = await report(owner);
    expect((await call(colleague, 'GET', `/admin/v1/analytics/reports/${own.id}`)).status).toBe(
      404,
    );
    expect(
      await ok(
        await call(owner, 'PATCH', `/admin/v1/analytics/reports/${r.id}`, {
          name: `Renamed ${run}`,
          query: { ...range, country: 'GH' },
          shared_role_id: null,
        }),
      ),
    ).toMatchObject({
      name: `Renamed ${run}`,
      query: { ...range, country: 'GH' },
      shared_role_id: null,
    });
    expect(
      (
        await call(owner, 'PATCH', `/admin/v1/analytics/reports/${r.id}`, {
          query: { ...range, x: 1 },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(scheduler, 'POST', '/admin/v1/analytics/reports', {
          name: 'No',
          tab: 'safety',
          query: range,
        })
      ).status,
    ).toBe(403);
    await ok(await call(owner, 'DELETE', `/admin/v1/analytics/reports/${own.id}`), 204);
    expect(await auditOf(r.id)).toEqual(['analytics.report.create', 'analytics.report.update']);
    expect(await auditOf(own.id)).toEqual(['analytics.report.create', 'analytics.report.delete']);
  });

  test('schedules: active admin recipients only (rule 18); weekly needs a weekday and monthly a day (rule 19); next_run_at in the schedule’s time zone; edited, paused and deleted, audited', async () => {
    const r = await report(owner);
    const create = (extra: Json) =>
      call(scheduler, 'POST', '/admin/v1/analytics/schedules', {
        report_id: r.id,
        frequency: 'weekly',
        run_weekday: 1,
        run_time_local: '08:30',
        timezone: 'Africa/Lagos',
        recipient_admin_ids: [owner.adminId],
        reason,
        ...extra,
      });
    const path = async (res: Response) => [
      res.status,
      ((await json(res)).errors as Json[])?.[0]?.path,
    ];
    expect(await path(await create({ recipient_admin_ids: [crypto.randomUUID()] }))).toEqual([
      422,
      'recipient_admin_ids',
    ]);
    expect(await path(await create({ run_weekday: null }))).toEqual([422, 'run_weekday']);
    expect(await path(await create({ frequency: 'monthly', run_weekday: undefined }))).toEqual([
      422,
      'run_monthday',
    ]);
    expect(await path(await create({ timezone: 'Mars/Olympus' }))).toEqual([422, 'timezone']);
    expect((await create({ format: 'xlsx' })).status).toBe(422);
    const s = (await ok(await create({}), 201)) as Json & { id: string };
    expect(s).toMatchObject({
      frequency: 'weekly',
      run_weekday: 1,
      run_monthday: null,
      run_time_local: '08:30',
      format: 'csv',
      is_active: true,
    });
    const when = async (id: string) => {
      const [row] = await database.db.execute<{
        local: string;
        dow: number;
        dom: number;
        ahead: boolean;
        within: boolean;
      }>(sql`
        SELECT to_char(next_run_at AT TIME ZONE timezone, 'HH24:MI') AS local,
               extract(isodow FROM next_run_at AT TIME ZONE timezone)::int AS dow,
               extract(day FROM next_run_at AT TIME ZONE timezone)::int AS dom,
               next_run_at > now() AS ahead,
               next_run_at <= now() + CASE frequency WHEN 'daily' THEN interval '1 day'
                                                     WHEN 'weekly' THEN interval '7 days'
                                                     ELSE interval '1 month' END AS within
          FROM scheduled_exports WHERE id = ${id}::uuid`);
      return row!;
    };
    expect(await when(s.id)).toMatchObject({ local: '08:30', dow: 1, ahead: true, within: true });
    // Monthly on the 28th at 23:45 in another zone; then paused.
    const edited = await ok(
      await call(scheduler, 'PATCH', `/admin/v1/analytics/schedules/${s.id}`, {
        frequency: 'monthly',
        run_monthday: 28,
        run_time_local: '23:45',
        timezone: 'Europe/London',
        recipient_admin_ids: [owner.adminId, scheduler.adminId, owner.adminId],
        reason,
      }),
    );
    expect(edited).toMatchObject({
      run_weekday: null,
      run_monthday: 28,
      timezone: 'Europe/London',
    });
    expect((edited.recipient_admin_ids as string[]).sort()).toEqual(
      [owner.adminId, scheduler.adminId].sort(),
    );
    expect(await when(s.id)).toMatchObject({ local: '23:45', dom: 28, ahead: true, within: true });
    await ok(
      await call(scheduler, 'PATCH', `/admin/v1/analytics/schedules/${s.id}`, {
        is_active: false,
        reason,
      }),
    );
    const listed = await ok(
      await call(scheduler, 'GET', `/admin/v1/analytics/schedules?report_id=${r.id}`),
    );
    expect((listed.items as Json[]).map((x) => [x.id, x.is_active])).toEqual([[s.id, false]]);
    expect((await call(owner, 'GET', '/admin/v1/analytics/schedules')).status).toBe(403);
    await ok(
      await call(scheduler, 'DELETE', `/admin/v1/analytics/schedules/${s.id}`, { reason }),
      204,
    );
    expect(await auditOf(s.id)).toEqual([
      'analytics.schedule.create',
      'analytics.schedule.update',
      'analytics.schedule.update',
      'analytics.schedule.delete',
    ]);
  });

  test('deleting a report deletes its schedules and audits each with it (rule 20)', async () => {
    const r = await report(owner);
    const daily = (await ok(
      await call(scheduler, 'POST', '/admin/v1/analytics/schedules', {
        report_id: r.id,
        frequency: 'daily',
        recipient_admin_ids: [owner.adminId],
        reason,
      }),
      201,
    )) as Json & { id: string };
    expect(daily).toMatchObject({ run_time_local: '08:00', timezone: 'Africa/Lagos' });
    await ok(await call(owner, 'DELETE', `/admin/v1/analytics/reports/${r.id}`), 204);
    const [left] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM scheduled_exports WHERE id = ${daily.id}::uuid`);
    expect(left!.n).toBe(0);
    expect(await auditOf(daily.id)).toEqual([
      'analytics.schedule.create',
      'analytics.schedule.delete',
    ]);
    expect(await auditOf(r.id)).toEqual(['analytics.report.create', 'analytics.report.delete']);
  });

  test('rules 18 and 19: a suspended admin is not a recipient; a month day outside 1–28 is refused', async () => {
    const r = await report(owner);
    const gone = await makeAdmin('gone', ['analytics.read']);
    await database.db.execute(sql`
      UPDATE admin_users SET status = 'suspended' WHERE id = ${gone.adminId}::uuid`);
    const create = (extra: Json) =>
      call(scheduler, 'POST', '/admin/v1/analytics/schedules', {
        report_id: r.id,
        frequency: 'monthly',
        run_monthday: 15,
        run_time_local: '08:30',
        timezone: 'Africa/Lagos',
        recipient_admin_ids: [owner.adminId],
        reason,
        ...extra,
      });
    const path = async (res: Response) => [
      res.status,
      ((await json(res)).errors as Json[])?.[0]?.path,
    ];
    expect(
      await path(await create({ recipient_admin_ids: [owner.adminId, gone.adminId] })),
    ).toEqual([422, 'recipient_admin_ids']);
    expect(await path(await create({ run_monthday: 0 }))).toEqual([422, 'run_monthday']);
    expect(await path(await create({ run_monthday: 29 }))).toEqual([422, 'run_monthday']);
    expect((await create({ run_monthday: 28 })).status).toBe(201);
  });

  test('next_run_at, rule 19, against the zone’s own clock: daily earlier today runs tomorrow; weekly on today’s weekday runs today when later and in 7 days when earlier', async () => {
    const r = await report(owner);
    // A zone whose wall clock is near noon now, so "earlier" and "later" today always exist and
    // the test asserts on every run (P-0975: before, it returned early near Lagos midnight).
    const [picked] = await database.db.execute<{ name: string }>(sql`
      SELECT name FROM pg_timezone_names
       WHERE name ~ '^Etc/GMT[+-][0-9]+$'
         AND extract(hour FROM now() AT TIME ZONE name) BETWEEN 11 AND 12
       ORDER BY name LIMIT 1`);
    const zone = picked!.name;
    const [now] = await database.db.execute<{ local: string }>(sql`
      SELECT to_char(now() AT TIME ZONE ${zone}, 'YYYY-MM-DD"T"HH24:MI:SS') AS local`);
    const local = new Date(`${now!.local}Z`); // the zone's wall clock, read as UTC for arithmetic
    const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
    expect(minutes).toBeGreaterThanOrEqual(11 * 60);
    const hhmm = (m: number) =>
      `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const day = (offset: number) =>
      new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + offset))
        .toISOString()
        .slice(0, 10);
    const isoDow = ((local.getUTCDay() + 6) % 7) + 1;
    const make = async (extra: Json) =>
      (await ok(
        await call(scheduler, 'POST', '/admin/v1/analytics/schedules', {
          report_id: r.id,
          timezone: zone,
          recipient_admin_ids: [owner.adminId],
          reason,
          ...extra,
        }),
        201,
      )) as Json & { id: string };
    const localRun = async (id: string) => {
      const [row] = await database.db.execute<{ at: string }>(sql`
        SELECT to_char(next_run_at AT TIME ZONE timezone, 'YYYY-MM-DD HH24:MI') AS at
          FROM scheduled_exports WHERE id = ${id}::uuid`);
      return row!.at;
    };
    const earlier = hhmm(minutes - 2);
    const later = hhmm(minutes + 5);
    const daily = await make({ frequency: 'daily', run_time_local: earlier });
    expect(await localRun(daily.id)).toBe(`${day(1)} ${earlier}`);
    const weeklyLater = await make({
      frequency: 'weekly',
      run_weekday: isoDow,
      run_time_local: later,
    });
    expect(await localRun(weeklyLater.id)).toBe(`${day(0)} ${later}`);
    const weeklyEarlier = await make({
      frequency: 'weekly',
      run_weekday: isoDow,
      run_time_local: earlier,
    });
    expect(await localRun(weeklyEarlier.id)).toBe(`${day(7)} ${earlier}`);
  });

  test('export: a tab and its filters queued as the A34 CSV with the admin’s analytics.export scopes (rule 13); a member id refused (rule 11); XLSX 422; audited analytics.export.request', async () => {
    const queued = await call(exporter, 'POST', '/admin/v1/analytics/exports', {
      tab: 'markets',
      query: range,
      format: 'csv',
      reason,
    });
    expect(queued.status).toBe(202);
    const row = await json(queued);
    expect(row).toMatchObject({
      module: 'A34',
      kind: 'analytics',
      format: 'csv',
      status: 'queued',
    });
    const [stored] = await database.db.execute<{ filters: Json; permission_key: string }>(sql`
      SELECT filters, permission_key FROM admin_exports WHERE id = ${row.id as string}::uuid`);
    expect(stored).toEqual({
      filters: { tab: 'markets', query: range, scopes: [{ kind: 'global', value: null }] },
      permission_key: 'analytics.export',
    });
    expect(await auditOf(row.id as string)).toEqual(['analytics.export.request']);
    const refused = await call(exporter, 'POST', '/admin/v1/analytics/exports', {
      tab: 'safety',
      query: { ...range, user_id: crypto.randomUUID() },
      format: 'csv',
      reason,
    });
    expect([refused.status, ((await json(refused)).errors as Json[]).map((e) => e.path)]).toEqual([
      422,
      ['query.user_id'],
    ]);
    expect(
      (
        await call(exporter, 'POST', '/admin/v1/analytics/exports', {
          tab: 'markets',
          query: range,
          format: 'xlsx',
          reason,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(owner, 'POST', '/admin/v1/analytics/exports', {
          tab: 'markets',
          query: range,
          format: 'csv',
          reason,
        })
      ).status,
    ).toBe(403);
    await database.db.execute(sql`DELETE FROM admin_exports WHERE id = ${row.id as string}::uuid`);
  });

  test('a country-scoped admin exports a scoped tab but not Revenue, which is global only as A23 reads it (403 on the export; A23 GET /reports/revenue answers 404)', async () => {
    const markets = await call(countryExporter, 'POST', '/admin/v1/analytics/exports', {
      tab: 'markets',
      query: range,
      format: 'csv',
      reason,
    });
    expect(markets.status).toBe(202);
    const kept = await json(markets);
    const [stored] = await database.db.execute<{ filters: Json }>(sql`
      SELECT filters FROM admin_exports WHERE id = ${kept.id as string}::uuid`);
    expect(stored!.filters.scopes).toEqual([{ kind: 'country', value: 'NG' }]);
    const revenue = await call(countryExporter, 'POST', '/admin/v1/analytics/exports', {
      tab: 'revenue',
      query: { ...range, include_sandbox: 'false' },
      format: 'csv',
      reason,
    });
    expect([revenue.status, (await json(revenue)).reason]).toEqual([403, 'permission']);
    // A23's own read refuses the same admin: the pipeline counts an unscoped permission in global
    // scope only, and answers a scope mismatch 404 (rule 2).
    const a23 = await call(
      countryExporter,
      'GET',
      `/admin/v1/reports/revenue?from=${range.from}&to=${range.to}`,
    );
    expect(a23.status).toBe(404);
    // A global exporter may.
    expect(
      (
        await call(exporter, 'POST', '/admin/v1/analytics/exports', {
          tab: 'revenue',
          query: { ...range, include_sandbox: 'false' },
          format: 'csv',
          reason,
        })
      ).status,
    ).toBe(202);
    await database.db.execute(sql`
      DELETE FROM admin_exports
       WHERE requested_by IN (${countryExporter.adminId}::uuid, ${exporter.adminId}::uuid)`);
  });

  describe('the A34 installs CSV import (P-0980)', () => {
    const campaign = `p0980-${run}`;
    const header = 'day,platform,country,installs,campaign';
    const upload = (who: Who, lines: string[], fileName = 'installs-dec.csv') =>
      call(who, 'POST', '/admin/v1/analytics/installs/import', {
        file_name: fileName,
        csv: [header, ...lines].join('\n'),
        reason,
      });
    const stored = async () =>
      (
        await database.db.execute<{ key: string; installs: number; source: string }>(sql`
          SELECT day::text || ' ' || platform::text || ' ' || country::text || ' ' || campaign AS key,
                 installs, source
            FROM store_installs_daily WHERE campaign LIKE ${`${campaign}%`} ORDER BY 1`)
      ).map((row) => ({ ...row }));
    const errorsOf = async (res: Response) =>
      ((await json(res)).errors as Json[]).map((e) => [e.path, e.code]);

    test('all rows or none: inserted, then replaced and unchanged on a second file; audited with counts; analytics.schedules.manage is required', async () => {
      const first = await upload(scheduler, [
        `2026-12-01,ios,NG,120,${campaign}`,
        `2026-12-01,android,NG,340,${campaign}`,
        `2026-12-02,ios,NG,95,${campaign}-web`,
      ]);
      expect(await ok(first)).toEqual({ rows: 3, inserted: 3, updated: 0, unchanged: 0 });
      expect(first.headers.get('cache-control')).toBe('no-store');
      expect(await stored()).toEqual([
        { key: `2026-12-01 android NG ${campaign}`, installs: 340, source: 'manual' },
        { key: `2026-12-01 ios NG ${campaign}`, installs: 120, source: 'manual' },
        { key: `2026-12-02 ios NG ${campaign}-web`, installs: 95, source: 'manual' },
      ]);
      const second = await upload(scheduler, [
        `2026-12-01,ios,NG,125,${campaign}`,
        `2026-12-01,android,NG,340,${campaign}`,
      ]);
      expect(await ok(second)).toEqual({ rows: 2, inserted: 0, updated: 1, unchanged: 1 });
      expect((await stored())[1]).toEqual({
        key: `2026-12-01 ios NG ${campaign}`,
        installs: 125,
        source: 'manual',
      });
      const [audit] = await database.db.execute<{ after: Json; reason: string | null }>(sql`
        SELECT after, reason FROM admin_audit_log
         WHERE action = 'analytics.installs.import' AND admin_id = ${scheduler.adminId}::uuid
         ORDER BY id DESC LIMIT 1`);
      expect(audit!.after).toEqual({
        // Free text is masked in the audit row, as the payouts import's file name is.
        file_name: '[masked]',
        rows: 2,
        inserted: 0,
        updated: 1,
        unchanged: 1,
      });
      // An admin without analytics.schedules.manage is refused, and nothing is written.
      expect((await upload(owner, [`2026-12-03,ios,NG,1,${campaign}`])).status).toBe(403);
      expect((await stored()).length).toBe(3);
    });

    test('a bad line refuses the whole file, never echoing a cell; a formula, an unknown country, a duplicate and a store-reported row are each refused', async () => {
      await database.db.execute(sql`
        INSERT INTO store_installs_daily (day, platform, country, installs, source, campaign)
        VALUES ('2026-12-05', 'ios', 'NG', 700, 'store_report', ${`${campaign}-store`})`);
      const before = await stored();
      const res = await upload(scheduler, [
        `2026-12-06,ios,NG,10,${campaign}-new`,
        `2026-12-06,android,NG,=1+1,${campaign}`,
        `2026-12-06,android,NG,5,=HYPERLINK(1)`,
        `2026-02-30,ios,NG,5,${campaign}`,
        `2026-12-06,web,NG,5,${campaign}`,
        `2026-12-06,ios,ng,5,${campaign}`,
        `2026-12-06,ios,NG,-5,${campaign}`,
        `2026-12-06,ios,NG,10,${campaign}-new`,
      ]);
      expect(res.status).toBe(422);
      const body = JSON.stringify(await res.clone().json());
      expect(body).not.toContain('HYPERLINK');
      expect(await errorsOf(res)).toEqual([
        ['csv.line.3.installs', 'not_allowed'],
        ['csv.line.4.campaign', 'not_allowed'],
        ['csv.line.5.day', 'invalid_format'],
        ['csv.line.6.platform', 'invalid_format'],
        ['csv.line.7.country', 'invalid_format'],
        ['csv.line.8.installs', 'not_allowed'],
        ['csv.line.9.row', 'not_allowed'],
      ]);
      // Against what is stored: a country the catalogue does not know, and the store's own row.
      const stale = await upload(scheduler, [
        `2026-12-06,ios,XZ,5,${campaign}-new`,
        `2026-12-05,ios,NG,650,${campaign}-store`,
        `2026-12-06,android,NG,5,${campaign}-new`,
      ]);
      expect(await errorsOf(stale)).toEqual([
        ['csv.line.2.country', 'not_allowed'],
        ['csv.line.3.row', 'not_allowed'],
      ]);
      expect(await stored()).toEqual(before);
    });

    test('the row cap is analytics.installs_import_max_rows as set, not a default: at 2, three rows are refused whole', async () => {
      const [before] = await database.db.execute<{ value: unknown }>(sql`
        SELECT value FROM remote_config WHERE key = 'analytics.installs_import_max_rows'`);
      await database.db.execute(sql`
        UPDATE remote_config SET value = '2'::jsonb WHERE key = 'analytics.installs_import_max_rows'`);
      try {
        const res = await upload(scheduler, [
          `2026-12-10,ios,NG,1,${campaign}-cap`,
          `2026-12-11,ios,NG,1,${campaign}-cap`,
          `2026-12-12,ios,NG,1,${campaign}-cap`,
        ]);
        expect(await errorsOf(res)).toEqual([['csv', 'out_of_range']]);
        const two = await upload(scheduler, [
          `2026-12-10,ios,NG,1,${campaign}-cap`,
          `2026-12-11,ios,NG,1,${campaign}-cap`,
        ]);
        expect(await ok(two)).toMatchObject({ rows: 2, inserted: 2 });
      } finally {
        await database.db.execute(sql`
          UPDATE remote_config SET value = ${JSON.stringify(before!.value)}::jsonb
           WHERE key = 'analytics.installs_import_max_rows'`);
      }
    });

    test('two imports at once of the same new rows: one inserts them, the other finds them, never an error', async () => {
      const lines = [
        `2026-12-20,ios,NG,7,${campaign}-race`,
        `2026-12-20,android,NG,8,${campaign}-race`,
      ];
      const [a, b] = await Promise.all([upload(scheduler, lines), upload(scheduler, lines)]);
      const answers = [await ok(a), await ok(b)].map((x) => [x.inserted, x.unchanged]).sort();
      expect(answers).toEqual([
        [0, 2],
        [2, 0],
      ]);
    });

    test('the file’s shape: the header exactly, at least one row, at most the configured rows', async () => {
      const bad = await call(scheduler, 'POST', '/admin/v1/analytics/installs/import', {
        file_name: 'x.csv',
        csv: 'day,platform,country,installs\n2026-12-01,ios,NG,1',
        reason,
      });
      expect(await errorsOf(bad)).toEqual([['csv.header', 'invalid_format']]);
      expect(await errorsOf(await upload(scheduler, []))).toEqual([['csv', 'required']]);
      expect(
        (
          await call(scheduler, 'POST', '/admin/v1/analytics/installs/import', {
            file_name: 'x.csv',
            csv: `${header}\n2026-12-01,ios,NG,"1`,
            reason,
          })
        ).status,
      ).toBe(422);
    });
  });
});

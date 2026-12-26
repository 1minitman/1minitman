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
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createVariantSigner } from '../member-profile';
import { adminReportGetRoute, adminReportListRoute } from '@1minitman/contracts/routes';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { postgresSafetyReports, reportQueueCounts, type SafetyReports } from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-09-API-07 on PostgreSQL (P-0491; rules 15–18; TRX-283): A14 reports triage, resolve and
// duplicate, and the frozen evidence. Every member, report, case and evidence row is this run's
// own and removed after; assertions read only those rows. Evidence rows are written as the owner:
// no app login may insert them for another member (0097).

const url = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url || !ownerUrl)('A14 reports on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let failing: ReturnType<typeof createApp>;
  /** P-1063: the links the evidence store signed. */
  const evidenceLinks: { ref: { bucket: string; key: string }; options: object }[] = [];
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  const reportIds: string[] = [];
  let global: Who;
  let other: Who;
  let ghana: Who;
  let queue: Who;
  let stale: Who;
  let n = 0;
  const PERMISSIONS = ['reports.read', 'reports.action', 'conversations.read_reported'];

  const makeAdmin = async (
    label: string,
    scope: { kind: string; value?: string },
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_rep_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A14 reports test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(PERMISSIONS.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Reviewer',
          displayName: `Rev ${label}`,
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

  const member = async (country = 'NG') => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email) VALUES (${`rep.${run}.${n}@example.test`})
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Rep${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(row!.id, country);
    members.push(row!.id);
    return row!.id;
  };

  /** A report between two new members, with its A14 case in the reported member's country. */
  const report = async (
    options: { country?: string; reason?: string; claimedBy?: string; withCase?: boolean } = {},
  ) => {
    const country = options.country ?? 'NG';
    const reporter = await member(country);
    const reported = await member(country);
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context,
                           reason_key, details, include_messages, severity, sla_due_at)
      VALUES (${reporter}::uuid, ${reported}::uuid, 'user', ${reported}::uuid, 'chat_actions',
              ${options.reason ?? 'harass'}, 'Synthetic details', true, 5, now() + interval '1 hour')
      RETURNING id::text AS id`);
    reportIds.push(row!.id);
    let caseId: string | null = null;
    if (options.withCase ?? true) {
      const [created] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority,
                                      country, status, sla_due_at, claimed_by, claimed_at)
        VALUES ('report', ${reported}::uuid, 'reports', ${row!.id}::uuid, 5, ${country},
                ${options.claimedBy ? 'claimed' : 'queued'}::case_status_t, now() + interval '1 hour',
                ${options.claimedBy ?? null}::uuid,
                ${options.claimedBy ? sql`now()` : sql`NULL`})
        RETURNING id::text AS id`);
      caseId = created!.id;
      await database.db.execute(sql`
        UPDATE reports SET case_id = ${caseId}::uuid WHERE id = ${row!.id}::uuid`);
    }
    return { id: row!.id, reporter, reported, caseId };
  };

  /** A sanction a case decision applied, as MOD-05's command records it. */
  const applied = async (caseId: string, target: string, action = 'warn') => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                      target_id, action, reason_code)
      VALUES (${caseId}::uuid, 'admin', ${global.adminId}::uuid, ${target}::uuid, 'user',
              ${target}::uuid, ${action}::moderation_action_t, 'harassment')
      RETURNING id::text AS id`);
    return row!.id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    access = createAdminAccess({ appEnv: 'local', database });
    global = await makeAdmin('global', { kind: 'global' });
    other = await makeAdmin('other', { kind: 'global' });
    ghana = await makeAdmin('ghana', { kind: 'country', value: 'GH' });
    queue = await makeAdmin('queue', { kind: 'queue', value: 'report' });
    stale = await makeAdmin('stale', { kind: 'global' });
    await database.db.execute(sql`
      UPDATE admin_sessions SET reauth_at = now() - interval '1 day'
       WHERE admin_id = ${stale.adminId}::uuid`);
    const base = testAppDeps();
    const config = {
      getOr: (key: string, fallback: unknown) =>
        Promise.resolve(
          key === 'evidence.viewer_idle_minutes'
            ? 12
            : key === 'storage.download_url_seconds'
              ? 150
              : fallback,
        ),
    } as never;
    const storage = {
      presignDownload: (
        ref: { bucket: string; key: string },
        options?: { expiresInSeconds?: number },
      ) => ({
        url: `https://signed.example.test/${ref.bucket}/${ref.key}?ttl=${options?.expiresInSeconds}`,
        expiresAt: new Date(Date.now() + (options?.expiresInSeconds ?? 0) * 1000),
      }),
    } as never;
    const signer = createVariantSigner({ storage, ttlSeconds: () => Promise.resolve(3600) });
    // P-1063: the evidence token's store (main.ts passes `evidenceStorage`), recorded apart.
    const evidenceStorage = {
      presignDownload: (
        ref: { bucket: string; key: string },
        options?: {
          expiresInSeconds?: number;
          responseContentType?: string;
          responseContentDisposition?: string;
        },
      ) => {
        evidenceLinks.push({ ref, options: options ?? {} });
        return {
          url: `https://evidence.example.test/${ref.bucket}/${ref.key}?ttl=${options?.expiresInSeconds}`,
          expiresAt: new Date(Date.now() + (options?.expiresInSeconds ?? 0) * 1000),
        };
      },
    } as never;
    const reports = postgresSafetyReports({ database, config, signer, storage: evidenceStorage });
    const surfaces = (service: SafetyReports) => ({
      ...base.surfaces,
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: { readMe: access.readMe },
      safetyReports: {
        reports: service,
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
    });
    app = createApp({ ...base, surfaces: surfaces(reports) });
    failing = createApp({
      ...base,
      surfaces: surfaces({
        ...reports,
        openEvidence: () => Promise.reject(new Error('audit write failed')),
      }),
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          const reportArray = sql`${`{${reportIds.join(',')}}`}::uuid[]`;
          await tx.execute(sql`UPDATE reports SET duplicate_of = NULL, status = 'open'
                                WHERE id = ANY(${reportArray}) AND duplicate_of IS NOT NULL`);
          await tx.execute(sql`DELETE FROM reports WHERE id = ANY(${reportArray})`);
          // `moderation_actions` is append-only: rows the ledger points at stay, synthetic.
          await tx.execute(sql`
            DELETE FROM moderation_cases c WHERE c.subject_user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`);
          await tx.execute(sql`
            DELETE FROM users u WHERE u.id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)
               AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = u.id)`);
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
    await owner.end();
    await database.close();
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
    on = app,
  ) =>
    on.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' || path.endsWith('/evidence')
          ? {}
          : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'checked against the report rules';
  const auditOf = async (targetId: string) =>
    database.db.execute<{
      action: string;
      reason: string | null;
      permission_key: string | null;
    }>(sql`
      SELECT action, reason, permission_key FROM admin_audit_log
       WHERE target_id = ${targetId} ORDER BY id`);
  const reportRow = async (id: string) => {
    const [row] = await database.db.execute<{
      status: string;
      resolution_code: string | null;
      resolved: boolean;
      notified: boolean;
      duplicate_of: string | null;
      severity: number;
    }>(sql`
      SELECT status::text AS status, resolution_code, resolved_at IS NOT NULL AS resolved,
             reporter_notified_at IS NOT NULL AS notified, duplicate_of::text AS duplicate_of,
             severity
        FROM reports WHERE id = ${id}::uuid`);
    return row!;
  };
  const caseOf = async (id: string) => {
    const [row] = await database.db.execute<{ status: string; priority: number }>(sql`
      SELECT status::text AS status, priority FROM moderation_cases WHERE id = ${id}::uuid`);
    return row!;
  };

  test('rule 15: the list holds the caller’s scope only; a report out of scope is 404', async () => {
    const ng = await report({ country: 'NG' });
    const gh = await report({ country: 'GH' });
    const listed = async (who: Who) =>
      ((await json(await call(who, 'GET', '/reports?limit=100'))).items as Json[]).map(
        (item) => item.id,
      );
    expect(await listed(global)).toEqual(expect.arrayContaining([ng.id, gh.id]));
    const ghanaSees = await listed(ghana);
    expect(ghanaSees).toContain(gh.id);
    expect(ghanaSees).not.toContain(ng.id);
    const triage = await call(
      ghana,
      'PATCH',
      `/reports/${ng.id}`,
      { severity: 2, reason },
      {
        'if-match': '"x"',
      },
    );
    expect(triage.status).toBe(404);
    const evidence = await call(ghana, 'POST', `/reports/${ng.id}/evidence`, { reason });
    expect(evidence.status).toBe(404);
    expect((await auditOf(ng.id)).length).toBe(0);
  });

  test('the A33 Reports open tile (P-0970): open, triaged or in review, and overdue, in scope', async () => {
    // A reserved test country of its own, so the shared database's other reports do not count.
    const country = 'QN';
    const late = await report({ country });
    await report({ country });
    const closed = await report({ country });
    await database.db.execute(sql`
      UPDATE reports SET sla_due_at = now() - interval '1 minute' WHERE id = ${late.id}::uuid`);
    await database.db.execute(sql`
      UPDATE reports SET status = 'dismissed' WHERE id = ${closed.id}::uuid`);
    const counted = (scopes: { kind: 'country' | 'global'; value: string | null }[]) =>
      reportQueueCounts(database, { adminId: global.adminId, scopes });
    expect(await counted([{ kind: 'country', value: country }])).toEqual({ open: 2, overdue: 1 });
    expect(await counted([{ kind: 'country', value: 'QM' }])).toEqual({ open: 0, overdue: 0 });
    const all = await counted([{ kind: 'global', value: null }]);
    expect(all.open).toBeGreaterThanOrEqual(2);
    expect(all.overdue).toBeGreaterThanOrEqual(1);
  });

  test('one report by id (P-0653): the list’s item with the reporter and details, and its version; out of scope or unknown is 404', async () => {
    const ng = await report({ country: 'NG' });
    const theirs = await report({ claimedBy: other.adminId });
    const route = adminReportGetRoute;
    const got = await call(global, 'GET', `/reports/${ng.id}`);
    const one = (await expectContract(route, got, 200)) as Json;
    const listed = (
      (await json(await call(global, 'GET', `/reports?public_ref=${await refOf(ng.id)}`)))
        .items as Json[]
    )[0]!;
    // P-1042 (TRX-818): the list leaves the reporter and their words out; the detail has them.
    expect(one).toEqual({
      ...listed,
      reporter: expect.objectContaining({ user_id: ng.reporter }),
      details: 'Synthetic details',
    });
    // The ETag is the version a triage asks for.
    const etag = got.headers.get('etag')!;
    expect(
      (
        await call(
          global,
          'PATCH',
          `/reports/${ng.id}`,
          { severity: 2, reason },
          { 'if-match': etag },
        )
      ).status,
    ).toBe(200);
    await expectContract(route, await call(ghana, 'GET', `/reports/${ng.id}`), 404);
    await expectContract(route, await call(queue, 'GET', `/reports/${theirs.id}`), 404);
    await expectContract(route, await call(global, 'GET', `/reports/${crypto.randomUUID()}`), 404);
    await expectContract(route, await call(global, 'GET', '/reports/not-a-uuid'), 422);
    expect((await auditOf(theirs.id)).length).toBe(0);
    expect((await auditOf(ng.id)).map((row) => row.action)).toEqual(['report.triage']);
  });

  test('P-1042 (TRX-818) M3: a list row carries no reporter and no details', async () => {
    const ng = await report({ country: 'NG' });
    const res = await call(global, 'GET', `/reports?public_ref=${await refOf(ng.id)}`);
    const page = (await expectContract(adminReportListRoute, res, 200)) as Json;
    const [row] = page.items as Json[];
    expect(row!.id).toBe(ng.id);
    expect(row).not.toHaveProperty('reporter');
    expect(row).not.toHaveProperty('details');
    expect(JSON.stringify(page)).not.toContain('Synthetic details');
    expect(JSON.stringify(page)).not.toContain(ng.reporter);
    expect(row!.reported).toEqual(expect.objectContaining({ user_id: ng.reported }));
    // A list writes no audit row.
    expect((await auditOf(ng.reporter)).length).toBe(0);
  });

  test('P-1042 (TRX-818) M4: each detail open writes member.view for the reporter and the reported member; a 404 writes none', async () => {
    const ng = await report({ country: 'NG' });
    await expectContract(adminReportGetRoute, await call(ghana, 'GET', `/reports/${ng.id}`), 404);
    expect((await auditOf(ng.reporter)).length).toBe(0);
    expect((await auditOf(ng.reported)).length).toBe(0);
    for (let open = 0; open < 2; open += 1) {
      expect((await call(global, 'GET', `/reports/${ng.id}`)).status).toBe(200);
    }
    for (const member of [ng.reporter, ng.reported]) {
      expect([...(await auditOf(member))]).toEqual([
        { action: 'member.view', reason: null, permission_key: 'reports.read' },
        { action: 'member.view', reason: null, permission_key: 'reports.read' },
      ]);
    }
    // The report itself is not the target: the members are.
    expect((await auditOf(ng.id)).length).toBe(0);
  });

  test('rule 15: a queue reviewer sees unclaimed reports and their own claims, not another’s', async () => {
    const free = await report();
    const mine = await report({ claimedBy: queue.adminId });
    const theirs = await report({ claimedBy: other.adminId });
    const items = (
      (await json(await call(queue, 'GET', '/reports?limit=100'))).items as Json[]
    ).map((item) => item.id);
    expect(items).toEqual(expect.arrayContaining([free.id, mine.id]));
    expect(items).not.toContain(theirs.id);
  });

  test('triage: If-Match is the report’s updated_at; a stale tag is 412, none is 428; the case priority moves', async () => {
    const r = await report();
    const read = async () =>
      (
        (await json(await call(global, 'GET', `/reports?public_ref=${await refOf(r.id)}`)))
          .items as Json[]
      )[0]!;
    const before = await read();
    expect((await call(global, 'PATCH', `/reports/${r.id}`, { severity: 3, reason })).status).toBe(
      428,
    );
    const staleTag = await call(
      global,
      'PATCH',
      `/reports/${r.id}`,
      { severity: 3, reason },
      {
        'if-match': '"2020-01-01T00:00:00.000000Z"',
      },
    );
    expect(staleTag.status).toBe(412);
    const done = await call(
      global,
      'PATCH',
      `/reports/${r.id}`,
      { severity: 3, status: 'triaged', priority: 2, reason },
      { 'if-match': `"${before.updated_at as string}"` },
    );
    expect(done.status).toBe(200);
    const body = await json(done);
    expect(body).toMatchObject({ severity: 3, status: 'triaged' });
    expect(done.headers.get('etag')).toBe(`"${body.updated_at as string}"`);
    expect(await caseOf(r.caseId!)).toMatchObject({ priority: 2 });
    expect((await auditOf(r.id)).map((row) => [row.action, row.reason])).toEqual([
      ['report.triage', reason],
    ]);
  });

  test('triage with nothing to change is 422; triage of a resolved report is 409', async () => {
    const r = await report();
    const tag = `"${((await json(await call(global, 'GET', `/reports?public_ref=${await refOf(r.id)}`))).items as Json[])[0]!.updated_at as string}"`;
    expect(
      (await call(global, 'PATCH', `/reports/${r.id}`, { reason }, { 'if-match': tag })).status,
    ).toBe(422);
    await call(global, 'POST', `/reports/${r.id}/resolve`, {
      resolution: 'dismissed',
      resolution_code: 'no_breach',
      reason,
    });
    const fresh = `"${((await json(await call(global, 'GET', `/reports?public_ref=${await refOf(r.id)}`))).items as Json[])[0]!.updated_at as string}"`;
    const refused = await call(
      global,
      'PATCH',
      `/reports/${r.id}`,
      { severity: 1, reason },
      { 'if-match': fresh },
    );
    expect(refused.status).toBe(409);
    expect((await json(refused)).reason).toBe('illegal_state');
  });

  const refOf = async (id: string) => {
    const [row] = await database.db.execute<{ ref: string }>(sql`
      SELECT public_ref AS ref FROM reports WHERE id = ${id}::uuid`);
    return row!.ref;
  };

  test('resolve with an inactive sanction code is 422 not_allowed on resolution_code; the report stays open', async () => {
    const code = 'zz_p_inactive_code';
    await owner`
      INSERT INTO decision_reasons (domain, code, category, label_key, is_active)
      VALUES ('sanction', ${code}, 'other', 'reason.sanction.zz_p_inactive_code', false)
      ON CONFLICT (domain, code) DO UPDATE SET is_active = false`;
    try {
      const r = await report();
      const res = await call(global, 'POST', `/reports/${r.id}/resolve`, {
        resolution: 'dismissed',
        resolution_code: code,
        reason,
      });
      expect(res.status).toBe(422);
      const body = await json(res);
      expect(body.reason).toBe('validation');
      expect(JSON.stringify(body)).toContain('resolution_code');
      expect(JSON.stringify(body)).toContain('not_allowed');
      expect(await reportRow(r.id)).toMatchObject({ resolved: false, notified: false });
      expect(await caseOf(r.caseId!)).not.toMatchObject({ status: 'closed' });
    } finally {
      await owner`DELETE FROM decision_reasons WHERE domain = 'sanction' AND code = ${code}`;
    }
  });

  test('resolve dismissed: the case closes, no N22; a second resolve is 409', async () => {
    const r = await report();
    const res = await call(global, 'POST', `/reports/${r.id}/resolve`, {
      resolution: 'dismissed',
      resolution_code: 'no_breach',
      reason,
    });
    expect(res.status).toBe(200);
    expect(await reportRow(r.id)).toMatchObject({
      status: 'dismissed',
      resolution_code: 'no_breach',
      resolved: true,
      notified: false,
    });
    expect(await caseOf(r.caseId!)).toMatchObject({ status: 'closed' });
    const again = await call(global, 'POST', `/reports/${r.id}/resolve`, {
      resolution: 'dismissed',
      resolution_code: 'no_breach',
      reason,
    });
    expect(again.status).toBe(409);
    expect((await auditOf(r.id)).map((row) => row.action)).toEqual(['report.resolve']);
  });

  test('resolve actioned with no applied action is 409; after a sanction it resolves and N22 goes', async () => {
    const r = await report();
    const refused = await call(global, 'POST', `/reports/${r.id}/resolve`, {
      resolution: 'actioned',
      resolution_code: 'harassment',
      reason,
    });
    expect(refused.status).toBe(409);
    expect(await reportRow(r.id)).toMatchObject({ status: 'open', notified: false });
    // A dismissal on the case is not an action applied.
    await applied(r.caseId!, r.reported, 'dismiss');
    expect(
      (
        await call(global, 'POST', `/reports/${r.id}/resolve`, {
          resolution: 'actioned',
          resolution_code: 'harassment',
          reason,
        })
      ).status,
    ).toBe(409);
    await applied(r.caseId!, r.reported, 'warn');
    const done = await call(global, 'POST', `/reports/${r.id}/resolve`, {
      resolution: 'actioned',
      resolution_code: 'harassment',
      reason,
    });
    expect(done.status).toBe(200);
    expect(await reportRow(r.id)).toMatchObject({ status: 'actioned', notified: true });
  });

  test('resolve actioned after the sanction was reversed is 409; an unknown resolution code is 422', async () => {
    const r = await report();
    const warn = await applied(r.caseId!, r.reported, 'warn');
    await database.db.execute(sql`
      INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                      target_id, action, reason_code, reverses_action_id)
      VALUES (${r.caseId}::uuid, 'admin', ${global.adminId}::uuid, ${r.reported}::uuid, 'user',
              ${r.reported}::uuid, 'dismiss', 'no_breach', ${warn}::uuid)`);
    expect(
      (
        await call(global, 'POST', `/reports/${r.id}/resolve`, {
          resolution: 'actioned',
          resolution_code: 'harassment',
          reason,
        })
      ).status,
    ).toBe(409);
    const unknown = await call(global, 'POST', `/reports/${r.id}/resolve`, {
      resolution: 'dismissed',
      resolution_code: 'not_a_code',
      reason,
    });
    expect(unknown.status).toBe(422);
  });

  test('resolve: a case claimed by another reviewer is 409 and nothing changes', async () => {
    const r = await report({ claimedBy: other.adminId });
    const res = await call(global, 'POST', `/reports/${r.id}/resolve`, {
      resolution: 'dismissed',
      resolution_code: 'no_breach',
      reason,
    });
    expect(res.status).toBe(409);
    expect(await reportRow(r.id)).toMatchObject({ status: 'open', resolved: false });
    expect(await caseOf(r.caseId!)).toMatchObject({ status: 'claimed' });
  });

  test('duplicate: links to an open primary; resolving the primary closes it and N22 reaches its reporter', async () => {
    const primary = await report();
    const dup = await report();
    const linked = await call(global, 'POST', `/reports/${dup.id}/duplicate`, {
      primary_report_id: primary.id,
      reason,
    });
    expect(linked.status).toBe(200);
    expect(await reportRow(dup.id)).toMatchObject({
      status: 'duplicate',
      duplicate_of: primary.id,
    });
    expect(await caseOf(dup.caseId!)).toMatchObject({ status: 'closed' });
    await applied(primary.caseId!, primary.reported, 'restrict');
    await call(global, 'POST', `/reports/${primary.id}/resolve`, {
      resolution: 'actioned',
      resolution_code: 'harassment',
      reason,
    });
    expect(await reportRow(dup.id)).toMatchObject({
      status: 'duplicate',
      resolution_code: 'harassment',
      resolved: true,
      notified: true,
    });
    expect((await auditOf(dup.id)).map((row) => row.action)).toEqual(['report.duplicate']);
  });

  test('duplicate refusals: itself, a duplicate primary, a resolved primary, a report others point at, chains', async () => {
    const a = await report();
    const b = await report();
    const c = await report();
    const refused = async (id: string, primary: string) => {
      const res = await call(global, 'POST', `/reports/${id}/duplicate`, {
        primary_report_id: primary,
        reason,
      });
      return [res.status, (await json(res)).reason];
    };
    expect(await refused(a.id, a.id)).toEqual([409, 'illegal_state']);
    // b → a; then a may not become a duplicate (others point at it), and nothing may point at b.
    expect(
      (
        await call(global, 'POST', `/reports/${b.id}/duplicate`, {
          primary_report_id: a.id,
          reason,
        })
      ).status,
    ).toBe(200);
    expect(await refused(a.id, c.id)).toEqual([409, 'illegal_state']);
    expect(await refused(c.id, b.id)).toEqual([409, 'illegal_state']);
    // No cycle: a → b is refused too (b is a duplicate).
    expect(await refused(a.id, b.id)).toEqual([409, 'illegal_state']);
    // A resolved primary.
    const d = await report();
    await call(global, 'POST', `/reports/${d.id}/resolve`, {
      resolution: 'dismissed',
      resolution_code: 'no_breach',
      reason,
    });
    expect(await refused(c.id, d.id)).toEqual([409, 'illegal_state']);
    // A primary out of scope is 404, not a hint that it exists.
    const gh = await report({ country: 'GH' });
    const ng = await report({ country: 'NG' });
    const outside = await call(ghana, 'POST', `/reports/${gh.id}/duplicate`, {
      primary_report_id: ng.id,
      reason,
    });
    expect(outside.status).toBe(404);
    expect(await reportRow(c.id)).toMatchObject({ status: 'open', duplicate_of: null });
  });

  test('rule 17: the watermark names the viewing admin and the time of this open, fresh on each open', async () => {
    const r = await report();
    const open = async () => {
      const before = Date.now();
      const res = await call(global, 'POST', `/reports/${r.id}/evidence`, { reason });
      expect(res.status).toBe(200);
      const watermark = (await json(res)).watermark as { display_name: string; opened_at: string };
      const at = Date.parse(watermark.opened_at);
      expect(watermark.display_name).toBe('Rev global');
      expect(at).toBeGreaterThanOrEqual(before - 1000);
      expect(at).toBeLessThanOrEqual(Date.now() + 1000);
      return watermark.opened_at;
    };
    const first = await open();
    await Bun.sleep(5);
    expect(await open()).not.toBe(first);
  });

  test('rules 16–17: frozen evidence only, roles not names, signed media, no-store, one audit row per open with its reason', async () => {
    const r = await report();
    // A screenshot as media.process leaves it (P-0760): active, the clean copy in `originals` at
    // its `u/<member>/<media>` key, and no renditions.
    const media = { id: crypto.randomUUID() };
    await database.db.execute(sql`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status)
      VALUES (${media.id}::uuid, ${r.reporter}::uuid, 'evidence',
              ${`u/${r.reporter}/${media.id}`}, 'image/jpeg', 1000, 'active')`);
    await owner`
      INSERT INTO report_evidence (report_id, kind, snapshot) VALUES
        (${r.id}::uuid, 'message_snapshot', ${owner.json([
          {
            id: crypto.randomUUID(),
            from: 'reporter',
            kind: 'text',
            body: 'hi',
            created_at: '2026-12-01T10:00:00+00:00',
          },
          {
            id: crypto.randomUUID(),
            from: 'reported',
            kind: 'text',
            body: 'send money',
            created_at: '2026-12-01T10:01:00+00:00',
          },
        ])}),
        (${r.id}::uuid, 'call_metadata', ${owner.json({
          started_at: '2026-12-01T11:00:00+00:00',
          answered_at: '2026-12-01T11:00:02+00:00',
          ended_at: '2026-12-01T11:00:44+00:00',
          duration_s: 42,
        })})`;
    await owner`
      INSERT INTO report_evidence (report_id, kind, media_id)
      VALUES (${r.id}::uuid, 'screenshot', ${media.id}::uuid)`;
    const res = await call(global, 'POST', `/reports/${r.id}/evidence`, { reason });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await json(res);
    expect(body).toMatchObject({
      report_id: r.id,
      idle_close_minutes: 12,
      watermark: { display_name: 'Rev global' },
    });
    const items = body.items as Json[];
    expect(items.map((item) => item.kind)).toEqual([
      'message_snapshot',
      'call_metadata',
      'screenshot',
    ]);
    expect(items[0]!.messages).toEqual([
      {
        sender: 'reporter',
        kind: 'text',
        text: 'hi',
        sent_at: '2026-12-01T10:00:00.000Z',
        safety_flags: [],
      },
      {
        sender: 'reported_member',
        kind: 'text',
        text: 'send money',
        sent_at: '2026-12-01T10:01:00.000Z',
        safety_flags: [],
      },
    ]);
    expect(JSON.stringify(body)).not.toContain(r.reported);
    expect(items[1]!.call).toEqual({
      started_at: '2026-12-01T11:00:00.000Z',
      duration_seconds: 42,
      answered: true,
      ended: true,
    });
    const signed = items[2]!.media as Json;
    // The processed screenshot's clean copy in `originals`, for at most 5 minutes (P-0760).
    expect(signed).toMatchObject({ media_id: media.id });
    expect(signed.url).toBe(
      // P-0995: a screenshot's link lives `storage.download_url_seconds` (150 here).
      `https://evidence.example.test/originals/u/${r.reporter}/${media.id}?ttl=150`,
    );
    expect(typeof signed.url_expires_at).toBe('string');
    await call(global, 'POST', `/reports/${r.id}/evidence`, { reason: 'second look at the shots' });
    const rows = await auditOf(r.id);
    expect(rows.map((row) => [row.action, row.reason, row.permission_key])).toEqual([
      ['report.evidence.view', reason, 'conversations.read_reported'],
      ['report.evidence.view', 'second look at the shots', 'conversations.read_reported'],
    ]);
  });

  test('P-0760: a screenshot is linked only once processed and not deleted; a reported photo is still signed from its renditions', async () => {
    const r = await report();
    const evidence = async (status: string, deleted = false) => {
      const id = crypto.randomUUID();
      await database.db.execute(sql`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status,
                                  deleted_at)
        VALUES (${id}::uuid, ${r.reporter}::uuid, 'evidence', ${`u/${r.reporter}/${id}`},
                'image/jpeg', 1000, ${status}::media_status_t,
                ${deleted ? sql`now()` : sql`NULL`})`);
      return id;
    };
    const processing = await evidence('processing');
    const deleted = await evidence('active', true);
    const photo = crypto.randomUUID();
    await database.db.execute(sql`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status,
                                face_match, moderation_status, variants)
      VALUES (${photo}::uuid, ${r.reported}::uuid, 'photo', ${`u/${r.reported}/${photo}`},
              'image/jpeg', 1000, 'active', 'match', 'approved',
              ${JSON.stringify({
                review: { key: `u/${r.reported}/${photo}/review.jpg`, mime: 'image/jpeg' },
              })}::jsonb)`);
    await owner`
      INSERT INTO report_evidence (report_id, kind, media_id, created_at) VALUES
        (${r.id}::uuid, 'screenshot', ${processing}::uuid, now() - interval '3 seconds'),
        (${r.id}::uuid, 'screenshot', ${deleted}::uuid, now() - interval '2 seconds'),
        (${r.id}::uuid, 'media', ${photo}::uuid, now() - interval '1 second')`;
    const res = await call(global, 'POST', `/reports/${r.id}/evidence`, { reason });
    expect(res.status).toBe(200);
    const items = (await json(res)).items as Json[];
    const byMedia = new Map(
      items.map((item) => [(item.media as Json).media_id, item.media as Json]),
    );
    expect(byMedia.get(processing)).toEqual({
      media_id: processing,
      url: null,
      url_expires_at: null,
      frozen: false,
    });
    expect(byMedia.get(deleted)).toEqual({
      media_id: deleted,
      url: null,
      url_expires_at: null,
      frozen: false,
    });
    expect(byMedia.get(photo)!.url).toBe(
      `https://signed.example.test/variants/u/${r.reported}/${photo}/review.jpg?ttl=300`,
    );
  });

  test('P-1063: a frozen copy is signed first, in originals with the evidence store and its own type; unfrozen or missing falls back to the live asset', async () => {
    const r = await report();
    const photo = async () => {
      const id = crypto.randomUUID();
      await database.db.execute(sql`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status,
                                  face_match, moderation_status, variants)
        VALUES (${id}::uuid, ${r.reported}::uuid, 'photo', ${`u/${r.reported}/${id}`},
                'image/jpeg', 1000, 'active', 'match', 'approved',
                ${JSON.stringify({
                  review: { key: `u/${r.reported}/${id}/review.jpg`, mime: 'image/jpeg' },
                })}::jsonb)`);
      return id;
    };
    const frozenPhoto = await photo();
    const missingPhoto = await photo();
    const livePhoto = await photo();
    const [copied] = await owner<{ id: string }[]>`
      INSERT INTO report_evidence (report_id, kind, media_id, created_at)
      VALUES (${r.id}::uuid, 'media', ${frozenPhoto}::uuid, now() - interval '3 seconds')
      RETURNING id::text AS id`;
    const copyKey = `e/frozen/r/${r.id}/${copied!.id}`;
    await owner`UPDATE report_evidence
                   SET frozen_key = ${copyKey}, frozen_mime = 'image/webp', frozen_at = now(),
                       frozen_state = 'copied'
                 WHERE id = ${copied!.id}::uuid`;
    const [missing] = await owner<{ id: string }[]>`
      INSERT INTO report_evidence (report_id, kind, media_id, created_at)
      VALUES (${r.id}::uuid, 'media', ${missingPhoto}::uuid, now() - interval '2 seconds')
      RETURNING id::text AS id`;
    await owner`UPDATE report_evidence SET frozen_at = now(), frozen_state = 'source_missing'
                 WHERE id = ${missing!.id}::uuid`;
    await owner`
      INSERT INTO report_evidence (report_id, kind, media_id, created_at)
      VALUES (${r.id}::uuid, 'media', ${livePhoto}::uuid, now() - interval '1 second')`;
    evidenceLinks.length = 0;

    const res = await call(global, 'POST', `/reports/${r.id}/evidence`, { reason });
    expect(res.status).toBe(200);
    const media = ((await json(res)).items as Json[]).map((item) => item.media as Json);
    expect(media[0]).toEqual({
      media_id: frozenPhoto,
      url: `https://evidence.example.test/originals/${copyKey}?ttl=150`,
      url_expires_at: expect.any(String),
      frozen: true,
    });
    expect(evidenceLinks).toEqual([
      {
        ref: { bucket: 'originals', key: copyKey },
        options: {
          expiresInSeconds: 150,
          responseContentType: 'image/webp',
          responseContentDisposition: 'inline',
        },
      },
    ]);
    for (const [index, id] of [
      [1, missingPhoto],
      [2, livePhoto],
    ] as const) {
      expect(media[index]).toEqual({
        media_id: id,
        url: `https://signed.example.test/variants/u/${r.reported}/${id}/review.jpg?ttl=300`,
        url_expires_at: expect.any(String),
        frozen: false,
      });
    }
  });

  test('the evidence order is stable when items share their frozen time: time, then kind, then id (P-0558)', async () => {
    const r = await report();
    const [media] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes)
      VALUES (${r.reporter}::uuid, 'evidence', ${`t/${run}/same-time`}, 'image/jpeg', 1000)
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      UPDATE media_assets SET variants = ${JSON.stringify({
        review: { key: `u/${r.reporter}/${media!.id}/review.jpg`, mime: 'image/jpeg' },
      })}::jsonb WHERE id = ${media!.id}::uuid`);
    // One frozen time for all three, and ids in the reverse of the expected order (uuid_v7 is
    // random within a millisecond, so ids never decide it): only the kind rank orders them.
    const frozen = '2026-12-01T12:00:00+00:00';
    const ids = [3, 2, 1].map(
      (n) => `0190a5a0-0000-7000-8000-${run.replace(/[^0-9a-f]/g, '0')}000${n}`,
    );
    await owner`
      INSERT INTO report_evidence (id, report_id, kind, media_id, snapshot, created_at) VALUES
        (${ids[2]!}::uuid, ${r.id}::uuid, 'screenshot', ${media!.id}::uuid, NULL, ${frozen}),
        (${ids[1]!}::uuid, ${r.id}::uuid, 'call_metadata', NULL, ${owner.json({
          started_at: '2026-12-01T11:00:00+00:00',
          answered_at: null,
          ended_at: '2026-12-01T11:00:05+00:00',
          duration_s: 0,
        })}, ${frozen}),
        (${ids[0]!}::uuid, ${r.id}::uuid, 'message_snapshot', NULL, ${owner.json([
          {
            id: crypto.randomUUID(),
            from: 'reporter',
            kind: 'text',
            body: 'same time',
            created_at: '2026-12-01T10:00:00+00:00',
          },
        ])}, ${frozen})`;
    const orders: string[][] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await call(global, 'POST', `/reports/${r.id}/evidence`, { reason });
      expect(res.status).toBe(200);
      orders.push(((await json(res)).items as Json[]).map((item) => String(item.kind)));
    }
    const expected = ['message_snapshot', 'call_metadata', 'screenshot'];
    expect(orders).toEqual([expected, expected, expected]);
  });

  test('evidence needs a step-up: a stale one is 403 reauth_required; no reason is 422; nothing audited', async () => {
    const r = await report();
    const res = await call(stale, 'POST', `/reports/${r.id}/evidence`, { reason });
    expect(res.status).toBe(403);
    expect((await json(res)).reason).toBe('reauth_required');
    const noReason = await call(global, 'POST', `/reports/${r.id}/evidence`, {});
    expect(noReason.status).toBe(422);
    expect((await auditOf(r.id)).length).toBe(0);
  });

  test('evidence whose audit write fails returns no evidence', async () => {
    const r = await report();
    const res = await call(global, 'POST', `/reports/${r.id}/evidence`, { reason }, {}, failing);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect((JSON.parse(text) as { reason: string }).reason).toBe('dependency_unavailable');
    expect(text).not.toContain('items');
    expect(text).not.toContain('watermark');
  });

  test('a report without a case is visible to a global admin and resolves dismissed', async () => {
    const r = await report({ withCase: false });
    const res = await call(global, 'POST', `/reports/${r.id}/resolve`, {
      resolution: 'dismissed',
      resolution_code: 'no_breach',
      reason,
    });
    expect(res.status).toBe(200);
    expect((await json(res)).case_id).toBeNull();
  });
});

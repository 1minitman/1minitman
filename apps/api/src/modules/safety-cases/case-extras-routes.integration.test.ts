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
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createQueueRegistry } from '../review-queue';
import { createCaseExtras, createSafetyCasesModule, type RestrictionPort } from './index';
import { AGE_CHECK_DUE_DAYS_KEY } from './infrastructure/age-check-store';

// MOD-09-API-06b (P-0490; GAP-MOD09-06, TRX-282) through the served app: the watch, QA and
// age-check routes behind their guards (`cases.read`, `cases.assign`, `cases.claim`), their
// answers as the contracts give them, and 503 when the module runs without them. The rules
// themselves are proven in case-extras and age-check integration tests. Every row is synthetic and
// this run's own; the period key and the one age_check reason are set for the run and put back.

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;
const CODE = 'possible_minor_r';

describe.skipIf(!url)('A14 watch, QA and age-check routes', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let pendingApp: ReturnType<typeof createApp>;
  let bareApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  let savedDays: string;
  let reviewer: Who;
  let decider: Who;
  let readOnly: Who;
  let n = 0;

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_cx_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'P-0490 watch, QA and age-check route test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `cx.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Reviewer',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx
        .insert(adminUserRoles)
        .values({ adminId: user!.id, roleId: role!.id, scopeKind: 'global' });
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

  /** A member and a report case about them; decided and sampled for QA when `decided`. */
  const reportCase = async (options: { claimedBy?: string; decided?: boolean } = {}) => {
    n += 1;
    const [user] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, country) VALUES (${`cx.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${user!.id}::uuid, ${`Cx${n}`}, DATE '1999-01-01', 'woman', 'men', 'long_term')`);
    members.push(user!.id);
    const decided = options.decided ?? false;
    const [kase] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    status, sla_due_at, claimed_by, claimed_at, decided_at,
                                    decision, sampled_for_qa)
      VALUES ('report', ${user!.id}::uuid, 'reports', uuid_v7(), 'NG',
              ${decided ? 'decided' : options.claimedBy ? 'claimed' : 'queued'}::case_status_t,
              now() + interval '24 hours', ${options.claimedBy ?? null}::uuid,
              ${options.claimedBy ? sql`now()` : sql`NULL`}, ${decided ? sql`now()` : sql`NULL`},
              ${decided ? sql`'dismiss'::moderation_action_t` : sql`NULL`}, ${decided})
      RETURNING id::text AS id`);
    return { caseId: kase!.id, memberId: user!.id };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    access = createAdminAccess({ appEnv: 'local', database });
    reviewer = await makeAdmin('reviewer', [
      'cases.read',
      'cases.claim',
      'cases.assign',
      'age_checks.view_document',
    ]);
    decider = await makeAdmin('decider', ['cases.read', 'cases.claim', 'cases.assign']);
    readOnly = await makeAdmin('reader', ['cases.read']);
    const [row] = await database.db.execute<{ text: string }>(sql`
      SELECT value::text AS text FROM remote_config WHERE key = ${AGE_CHECK_DUE_DAYS_KEY}`);
    savedDays = row!.text;
    await database.db.execute(sql`
      UPDATE remote_config SET value = '14'::jsonb WHERE key = ${AGE_CHECK_DUE_DAYS_KEY}`);
    await database.db.execute(sql`
      INSERT INTO decision_reasons (domain, code, label_key, member_message_key)
      VALUES ('age_check', ${CODE}, 'reason.age_check.test', 'age_check.test')
      ON CONFLICT DO NOTHING`);
    const base = testAppDeps();
    const scopesOf = (adminId: string, permission: string) =>
      adminScopes(database, adminId, permission);
    const cases = createSafetyCasesModule({
      database,
      config: { getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback) } as never,
      scopesOf,
      registry: createQueueRegistry(),
      adminStream: { publishToAll: () => Promise.resolve(1) } as never,
      logger: base.logger,
    });
    const pending: RestrictionPort = {
      apply: () =>
        Promise.resolve({
          kind: 'pending_approval',
          approvalId: '00000000-0000-7000-8000-0000000000bb',
          expiresAt: '2030-01-01T00:00:00.000Z',
        }),
    };
    const build = (extras?: ReturnType<typeof createCaseExtras>) =>
      createApp({
        ...base,
        surfaces: {
          ...base.surfaces,
          auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
          adminAccess: { readMe: access.readMe },
          safetyCases: { cases, scopesOf, ...(extras ? { caseExtras: extras } : {}) },
        },
      });
    const storage = {
      presignDownload: (ref: { bucket: string; key: string }) => ({
        url: `https://r2.test/${ref.bucket}/${ref.key}`,
        expiresAt: new Date(0),
      }),
    };
    app = build(createCaseExtras(database, undefined, storage));
    pendingApp = build(createCaseExtras(database, pending));
    bareApp = build();
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
      await tx.execute(sql`
        UPDATE remote_config SET value = ${savedDays}::text::jsonb WHERE key = ${AGE_CHECK_DUE_DAYS_KEY}`);
      await tx.execute(
        sql`DELETE FROM decision_reasons WHERE domain = 'age_check' AND code = ${CODE}`,
      );
      await tx.execute(sql`DELETE FROM age_verification_requests WHERE user_id = ANY(${ids})`);
      await tx.execute(
        sql`DELETE FROM media_assets WHERE kind = 'evidence' AND user_id = ANY(${ids})`,
      );
      await tx.execute(sql`
        DELETE FROM moderation_cases c
         WHERE (c.subject_user_id = ANY(${ids}) OR c.source_id IN (
                  SELECT id FROM moderation_cases WHERE subject_user_id = ANY(${ids})))
           AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`);
      await tx.execute(sql`
        DELETE FROM users u WHERE u.id = ANY(${ids})
           AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)
           AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = u.id)`);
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

  const call = (who: Who, method: string, path: string, body?: unknown, on = app) =>
    on.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': crypto.randomUUID(),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'reviewed against the safety rules';

  test('PUT and DELETE /cases/{id}/watch answer whether the caller watches, under cases.read', async () => {
    const { caseId } = await reportCase();
    const put = await call(readOnly, 'PUT', `/cases/${caseId}/watch`);
    const del = await call(readOnly, 'DELETE', `/cases/${caseId}/watch`);
    expect([put.status, await json(put), del.status, await json(del)]).toEqual([
      200,
      { case_id: caseId, watching: true },
      200,
      { case_id: caseId, watching: false },
    ]);
  });

  test('POST /cases/{id}/qa answers the case detail with its verdict; disagreeing needs qa_reason', async () => {
    const { caseId } = await reportCase({ claimedBy: decider.adminId, decided: true });
    const refused = await call(reviewer, 'POST', `/cases/${caseId}/qa`, {
      verdict: 'disagree',
      reason,
    });
    const res = await call(reviewer, 'POST', `/cases/${caseId}/qa`, { verdict: 'agree', reason });
    const body = await json(res);
    expect({
      refused: refused.status,
      status: res.status,
      id: body.id,
      qa: { ...(body.qa as Json), at: typeof (body.qa as Json).at } as Json,
    }).toEqual({
      refused: 422,
      status: 200,
      id: caseId,
      qa: {
        verdict: 'agree',
        reason: null,
        by: { admin_id: reviewer.adminId, display_name: 'reviewer' },
        at: 'string',
        followup_case_id: null,
      },
    });
  });

  test('QA needs cases.assign: a reader is 403', async () => {
    const { caseId } = await reportCase({ claimedBy: decider.adminId, decided: true });
    const res = await call(readOnly, 'POST', `/cases/${caseId}/qa`, { verdict: 'agree', reason });
    expect(res.status).toBe(403);
  });

  test('the age check through the routes: request 200, decide passed 200, a failed ban sent for approval 202', async () => {
    const asked = await reportCase({ claimedBy: reviewer.adminId });
    const request = { reason_code: CODE, member_message_key: 'age_check.test', reason };
    const opened = await call(reviewer, 'POST', `/cases/${asked.caseId}/age-check`, request);
    const view = await json(opened);
    await database.db.execute(sql`
      UPDATE age_verification_requests SET submitted_at = now() WHERE id = ${view.id as string}::uuid`);
    const passed = await call(reviewer, 'POST', `/age-checks/${view.id as string}/decide`, {
      result: 'passed',
      reason,
    });
    const other = await reportCase({ claimedBy: reviewer.adminId });
    const second = await json(
      await call(reviewer, 'POST', `/cases/${other.caseId}/age-check`, request, pendingApp),
    );
    await database.db.execute(sql`
      UPDATE age_verification_requests SET submitted_at = now() WHERE id = ${second.id as string}::uuid`);
    const failed = await call(
      reviewer,
      'POST',
      `/age-checks/${second.id as string}/decide`,
      { result: 'failed', reason },
      pendingApp,
    );
    expect({
      opened: [opened.status, view.status, view.case_id],
      passed: [passed.status, (await json(passed)).status],
      failed: [failed.status, await json(failed)],
    }).toEqual({
      opened: [200, 'open', asked.caseId],
      passed: [200, 'passed'],
      failed: [
        202,
        {
          approval_id: '00000000-0000-7000-8000-0000000000bb',
          status: 'pending',
          expires_at: '2030-01-01T00:00:00.000Z',
        },
      ],
    });
  });

  test('without the watch, QA and age-check service every route answers 503', async () => {
    const { caseId } = await reportCase({ claimedBy: reviewer.adminId });
    const statuses = [
      (await call(reviewer, 'PUT', `/cases/${caseId}/watch`, undefined, bareApp)).status,
      (await call(reviewer, 'DELETE', `/cases/${caseId}/watch`, undefined, bareApp)).status,
      (await call(reviewer, 'POST', `/cases/${caseId}/qa`, { verdict: 'agree', reason }, bareApp))
        .status,
      (
        await call(
          reviewer,
          'POST',
          `/cases/${caseId}/age-check`,
          { reason_code: CODE, member_message_key: 'age_check.test', reason },
          bareApp,
        )
      ).status,
      (
        await call(
          reviewer,
          'POST',
          `/age-checks/${crypto.randomUUID()}/decide`,
          { result: 'passed', reason },
          bareApp,
        )
      ).status,
    ];
    expect(statuses).toEqual([503, 503, 503, 503, 503]);
  });

  test('POST /age-checks/{id}/document: the signed link with no-store under age_checks.view_document; a reader and a case reviewer without the key are 403, nothing audited', async () => {
    const asked = await reportCase({ claimedBy: reviewer.adminId });
    const request = { reason_code: CODE, member_message_key: 'age_check.test', reason };
    const view = await json(
      await call(reviewer, 'POST', `/cases/${asked.caseId}/age-check`, request),
    );
    const [media] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
      VALUES (${asked.memberId}::uuid, 'evidence', ${`u/${asked.memberId}/id`}, 'image/png', 10,
              'active')
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      UPDATE age_verification_requests SET media_id = ${media!.id}::uuid, submitted_at = now()
       WHERE id = ${view.id as string}::uuid`);
    const res = await call(reviewer, 'POST', `/age-checks/${view.id as string}/document`, {
      reason,
    });
    const denied = await call(readOnly, 'POST', `/age-checks/${view.id as string}/document`, {
      reason,
    });
    // `decider` holds cases.read, cases.claim and cases.assign in scope, not age_checks.view_document.
    const claimer = await call(decider, 'POST', `/age-checks/${view.id as string}/document`, {
      reason,
    });
    const audits = await database.db.execute<{ admin_id: string }>(sql`
      SELECT admin_id::text AS admin_id FROM admin_audit_log
       WHERE action = 'age_check.document.view' AND target_id = ${view.id as string}`);
    expect({
      status: res.status,
      cache: res.headers.get('cache-control'),
      body: await json(res),
      denied: denied.status,
      claimer: claimer.status,
      audits: audits.map((row) => row.admin_id),
    }).toEqual({
      status: 200,
      cache: 'no-store',
      body: {
        url: `https://r2.test/originals/u/${asked.memberId}/id`,
        mime_type: 'image/png',
        expires_at: new Date(0).toISOString(),
      },
      denied: 403,
      claimer: 403,
      audits: [reviewer.adminId],
    });
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
  CASE_PRIORITY,
} from '@1minitman/db/schema';
import { withRemoteConfigForTest, withSharedTablesLock } from '@1minitman/db/test-support';
import { SANCTION_CATEGORIES } from '@1minitman/contracts';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createQueueRegistry } from '../review-queue';
import {
  caseReasonDecisions,
  caseScopeSql,
  createSafetyCasesModule,
  supportTicketCases,
  type RestrictionPort,
} from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-09-API-06 (P-0487) on PostgreSQL: A14 cases, rules 13–15 and 18–21 (TRX-279). Every row is
// synthetic and this run's own (its members, reports and cases), removed after. Ordering tests run
// in a country no other suite uses, so other suites' cases never take part.
// QQ, a reserved test code, is safety-cases' own (P-0952: its members are placed through the
// location write, which needs a countries row; AQ, BV and TF are the worker broadcast suite's).

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url)('A14 cases on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  /** The same routes with a RestrictionPort that applies (or sends a ban for approval). */
  let sanctionApp: ReturnType<typeof createApp>;
  /** A RestrictionPort that sends a ban for a second admin, with a real approval row. */
  let banApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  let spyScopes = false;
  const openDuringScopes: number[] = [];
  const published: { type: string; data: Json; permission: string }[] = [];
  const decidedHook: { caseId: string; decision: string }[] = [];
  const applied: {
    action: string;
    memberId: string;
    suggested?: string;
    offLadderReason?: string;
    restrictionSource?: string;
  }[] = [];
  let global: Who;
  // P-1007: the detail's history length, set by the test that reads it.
  let historyItems = 50;
  let other: Who;
  let heardIsland: Who;
  let heardIsland2: Who;
  let reportQueue: Who;
  let lagos: Who;
  let resting: Who;
  let mediaQueue: Who;
  let paymentQueue: Who;
  let n = 0;

  const makeAdmin = async (
    label: string,
    scope: { kind: string; value?: string },
    permissions = ['cases.read', 'cases.claim', 'cases.assign'],
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_cas_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A14 cases test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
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

  const member = async (country = 'NG') => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email) VALUES (${`cas.${run}.${n}@example.test`})
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Cas${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(row!.id, country);
    members.push(row!.id);
    return row!.id;
  };

  /** A report and its case, as MOD-09-API-04 will file them. */
  const reportCase = async (
    options: {
      reason?: 'harass' | 'minor' | 'fake' | 'offline' | 'other';
      country?: string;
      dueMinutes?: number;
      priority?: number;
      claimedBy?: string;
      claimedMinutesAgo?: number;
    } = {},
  ) => {
    const country = options.country ?? 'NG';
    const reporter = await member(country);
    const reported = await member(country);
    const reason = options.reason ?? 'fake';
    const due = options.dueMinutes ?? 60;
    const [report] = await database.db.execute<{ id: string; severity: number }>(sql`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context,
                           reason_key, severity, sla_due_at)
      SELECT ${reporter}::uuid, ${reported}::uuid, 'user', ${reported}::uuid, 'spec_profile',
             key, severity, now() + make_interval(mins => ${due})
        FROM report_reasons WHERE key = ${reason}
      RETURNING id::text AS id, severity`);
    const claimed = options.claimedBy
      ? sql`'claimed', ${options.claimedBy}::uuid,
            now() - make_interval(mins => ${options.claimedMinutesAgo ?? 0})`
      : sql`'queued', NULL, NULL`;
    const [kase] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority,
                                    country, sla_due_at, status, claimed_by, claimed_at)
      VALUES ('report', ${reported}::uuid, 'reports', ${report!.id}::uuid,
              ${options.priority ?? report!.severity}, ${country},
              now() + make_interval(mins => ${due}), ${claimed})
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      UPDATE reports SET case_id = ${kase!.id}::uuid WHERE id = ${report!.id}::uuid`);
    return { caseId: kase!.id, reportId: report!.id, reporter, reported };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    access = createAdminAccess({ appEnv: 'local', database });
    global = await makeAdmin('global', { kind: 'global' });
    other = await makeAdmin('other', { kind: 'global' });
    heardIsland = await makeAdmin('hm', { kind: 'country', value: 'QQ' });
    heardIsland2 = await makeAdmin('hmtwo', { kind: 'country', value: 'QQ' });
    reportQueue = await makeAdmin('reports', { kind: 'queue', value: 'report' });
    lagos = await makeAdmin('lagos', { kind: 'city', value: 'Lagos' });
    resting = await makeAdmin('resting', { kind: 'global' });
    await database.db.execute(sql`
      UPDATE admin_users SET status = 'suspended' WHERE id = ${resting.adminId}::uuid`);
    mediaQueue = await makeAdmin('media', { kind: 'queue', value: 'media_review' });
    paymentQueue = await makeAdmin('payments', { kind: 'queue', value: 'payment_risk' });
    const base = testAppDeps();
    const config = { getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback) };
    const hub = {
      publishToAll: (event: { type: string; data: Json; permission: string }) => {
        published.push({ type: event.type, data: event.data, permission: event.permission });
        return Promise.resolve(1);
      },
    };
    const scopesOf = async (adminId: string, permission: string) => {
      // P-1396: while spying, how many admin-login sessions are inside a transaction when the
      // target's scopes are read (the assign reads them before its transaction opens).
      if (spyScopes && permission === 'cases.claim') {
        const [row] = await database.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND usename = current_user
             AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`);
        openDuringScopes.push(row!.n);
      }
      return adminScopes(database, adminId, permission);
    };
    const restrictions: RestrictionPort = {
      apply: (_tx, _actor, request) => {
        applied.push({
          action: request.action,
          memberId: request.memberId,
          ...(request.ladderSuggestion
            ? { suggested: (request.ladderSuggestion as { step: { action: string } }).step.action }
            : {}),
          ...(request.offLadderReason ? { offLadderReason: request.offLadderReason } : {}),
          ...(request.restrictionSource ? { restrictionSource: request.restrictionSource } : {}),
        });
        return Promise.resolve({ kind: 'applied', actionId: crypto.randomUUID() });
      },
    };
    const build = (port?: RestrictionPort) =>
      createApp({
        ...base,
        surfaces: {
          ...base.surfaces,
          auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
          adminAccess: { readMe: access.readMe },
          safetyCases: {
            cases: createSafetyCasesModule({
              database,
              config: config as never,
              historyItems: () => historyItems,
              scopesOf,
              registry: createQueueRegistry(),
              adminStream: hub as never,
              ...(port ? { restrictions: port } : {}),
              onDecided: (_tx, event) => {
                decidedHook.push({ caseId: event.caseId, decision: event.decision });
                return Promise.resolve();
              },
              logger: base.logger,
            }),
            scopesOf,
          },
        },
      });
    app = build();
    sanctionApp = build(restrictions);
    banApp = build({
      apply: async (tx, actor) => {
        const [approval] = await tx.execute<{ id: string; expires_at: string }>(sql`
          INSERT INTO admin_approvals (permission_key, action, target_type, reason, requested_by)
          VALUES ('users.ban', 'member.ban', 'users', 'a ban from a case, for a second admin',
                  ${actor.adminId}::uuid)
          RETURNING id::text AS id,
                    to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                      AS expires_at`);
        return {
          kind: 'pending_approval',
          approvalId: approval!.id,
          expiresAt: approval!.expires_at,
        };
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          const adminIds = sql`${`{${admins.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM notifications WHERE user_id = ANY(${ids})`);
          await tx.execute(sql`DELETE FROM admin_notifications WHERE admin_id = ANY(${adminIds})`);
          // `moderation_actions` is append-only (its trigger refuses even the ON DELETE SET NULL
          // of a deleted case or member), so rows the ledger points at stay, synthetic and unread.
          await tx.execute(sql`
            DELETE FROM moderation_cases c WHERE c.subject_user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`);
          // P-0870: the lost disputes behind the chargeback review cases, and their payments.
          await tx.execute(sql`
            DELETE FROM disputes WHERE transaction_id IN
              (SELECT id FROM transactions WHERE user_id = ANY(${ids}))`);
          await tx.execute(sql`DELETE FROM transactions WHERE user_id = ANY(${ids})`);
          await tx.execute(sql`
            DELETE FROM reports r WHERE r.reporter_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_cases c
                                WHERE c.source_table = 'reports' AND c.source_id = r.id)`);
          await tx.execute(sql`
            DELETE FROM users u WHERE u.id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)
               AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = u.id)
               AND NOT EXISTS (SELECT 1 FROM reports r
                                WHERE r.reporter_id = u.id OR r.reported_user_id = u.id)`);
          await tx.execute(sql`DELETE FROM admin_approvals WHERE requested_by = ANY(${adminIds})`);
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
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = (who: Who, method: string, path: string, body?: unknown, on = app) =>
    on.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'reviewed against the safety rules';
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);
  const caseOf = async (caseId: string) => {
    const [row] = await database.db.execute<Json>(sql`
      SELECT status::text AS status, priority, claimed_by::text AS claimed_by,
             decision::text AS decision, assigned_by::text AS assigned_by,
             escalated_at IS NOT NULL AS escalated
        FROM moderation_cases WHERE id = ${caseId}::uuid`);
    return row!;
  };
  const reportOf = async (reportId: string) => {
    const [row] = await database.db.execute<Json>(sql`
      SELECT status::text AS status, resolution_code, resolved_at IS NOT NULL AS resolved,
             reporter_notified_at IS NOT NULL AS notified
        FROM reports WHERE id = ${reportId}::uuid`);
    return row!;
  };
  const n22Of = async (userId: string) =>
    (
      await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM notifications
         WHERE user_id = ${userId}::uuid AND template_code = 'N22'`)
    )[0]!.n;
  const listIds = async (who: Who, query = '') => {
    const res = await call(who, 'GET', `/cases?limit=100${query}`);
    expect(res.status).toBe(200);
    return ((await json(res)).items as Json[]).map((item) => item.id);
  };
  const claim = (who: Who, caseId: string, on = app) =>
    call(who, 'POST', `/cases/${caseId}/claim`, { reason }, on);
  const decide = (who: Who, caseId: string, body: Json, on = app) =>
    call(
      who,
      'POST',
      `/cases/${caseId}/decide`,
      { reason, reason_code: 'harassment', ...body },
      on,
    );

  test('rule 13: claim-next takes harass and escalated cases before an older, lower-priority case', async () => {
    const older = await reportCase({ country: 'QQ', reason: 'fake', dueMinutes: 5 });
    const harass = await reportCase({ country: 'QQ', reason: 'harass', dueMinutes: 30 });
    const escalated = await reportCase({ country: 'QQ', reason: 'other', dueMinutes: 90 });
    expect((await claim(heardIsland, escalated.caseId)).status).toBe(200);
    expect((await decide(heardIsland, escalated.caseId, { decision: 'escalate' })).status).toBe(
      200,
    );
    expect(await caseOf(escalated.caseId)).toMatchObject({
      status: 'queued',
      priority: CASE_PRIORITY.highest,
      escalated: true,
    });
    const next = async () => {
      const res = await call(heardIsland, 'POST', '/cases/claim-next', { kind: 'report', reason });
      expect(res.status).toBe(200);
      return (await json(res)).id;
    };
    // Priority first (harass 5, escalated 5, fake 3), then the earlier SLA.
    expect([await next(), await next(), await next()]).toEqual([
      harass.caseId,
      escalated.caseId,
      older.caseId,
    ]);
    // None left in scope: 404. Another kind is never an A14 queue.
    expect(
      (await call(heardIsland, 'POST', '/cases/claim-next', { kind: 'report', reason })).status,
    ).toBe(404);
    expect(
      (await call(heardIsland, 'POST', '/cases/claim-next', { kind: 'media_review', reason }))
        .status,
    ).toBe(404);
    expect(await auditOf(harass.caseId)).toEqual(['case.claim']);
  });

  describe('P-1211: the list pages in CASE_QUEUE_ORDER by default (GAP-MOD04-26)', () => {
    let seeded = 0;
    /**
     * 55 report cases of one member, claimed by an admin of this seed alone, so `claimed_by=me`
     * lists exactly them: every priority 1–5, SLAs on an 11-slot grid from 2.5 hours overdue, so
     * ties in priority and SLA (broken by the id) are common and SLA order differs from queue order.
     */
    const seedQueue = async () => {
      seeded += 1;
      // Letters only: role keys take no digits.
      const owner = await makeAdmin(`queueorder${'abcdef'[seeded]}`, { kind: 'global' });
      const subject = await member();
      const ids = await database.db.execute<{ id: string }>(sql`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      priority, sla_due_at, status, claimed_by, claimed_at)
        SELECT 'report', ${subject}::uuid, 'reports', gen_random_uuid(), 'NG', 1 + (i * 7) % 5,
               date_trunc('minute', now()) + ((i * 13) % 11 - 5) * interval '30 minutes',
               'claimed', ${owner.adminId}::uuid, now()
          FROM generate_series(0, 54) AS i
        RETURNING id::text AS id`);
      const inOrder = async (order: ReturnType<typeof sql>) =>
        await database.db.execute<{ id: string; priority: number }>(sql`
          SELECT id::text AS id, priority FROM moderation_cases
           WHERE id = ANY(${`{${ids.map((row) => row.id).join(',')}}`}::uuid[]) ORDER BY ${order}`);
      const queue = await inOrder(sql`priority DESC, sla_due_at ASC, id ASC`);
      return {
        owner,
        expected: queue.map((row) => row.id),
        priorities: queue.map((row) => row.priority),
        bySla: (await inOrder(sql`sla_due_at ASC, id ASC`)).map((row) => row.id),
      };
    };
    const idsOf = (page: Json) => (page.items as Json[]).map((item) => item.id as string);
    const pagesOf = (who: Who) => async (query: string) => {
      const res = await call(who, 'GET', `/cases?claimed_by=me&${query}`);
      expect(res.status).toBe(200);
      return json(res);
    };

    /** Walks every page forwards, then back from the last page; returns both, page by page. */
    const walk = async (
      pageOf: (query: string) => Promise<Json>,
      idsOf: (page: Json) => string[],
    ) => {
      const forward: string[][] = [];
      let page = await pageOf('limit=25');
      forward.push(idsOf(page));
      while (page.next_cursor) {
        page = await pageOf(`limit=25&cursor=${page.next_cursor as string}`);
        forward.push(idsOf(page));
      }
      const backward: string[][] = [];
      while (page.prev_cursor) {
        page = await pageOf(`limit=25&cursor=${page.prev_cursor as string}`);
        backward.unshift(idsOf(page));
      }
      return { forward, backward };
    };

    test('priority:desc (the default) is priority, then SLA, then the id; sla_due_at:asc stays SLA order', async () => {
      const { owner, expected, priorities, bySla } = await seedQueue();
      const pageOf = pagesOf(owner);
      const page = await pageOf('limit=100');
      expect(idsOf(page)).toEqual(expected);
      expect((page.items as Json[]).map((item) => item.priority)).toEqual(priorities);
      expect(idsOf(await pageOf('limit=100&sort=priority:desc'))).toEqual(expected);
      // "Soonest deadline" is not the queue: it runs by SLA alone.
      const deadline = await pageOf('limit=100&sort=sla_due_at:asc');
      expect(idsOf(deadline)).toEqual(bySla);
      expect(bySla).not.toEqual(expected);
    });

    test('pages of 25 cross priority boundaries forwards and backwards, each case once', async () => {
      const { owner, expected, priorities } = await seedQueue();
      const { forward, backward } = await walk(pagesOf(owner), idsOf);
      expect(forward.map((ids) => ids.length)).toEqual([25, 25, 5]);
      expect(forward.flat()).toEqual(expected);
      expect(new Set(forward.flat()).size).toBe(55);
      expect(backward).toEqual(forward.slice(0, -1));
      // The pages break inside runs of one priority and cross from one priority to the next.
      expect(new Set(priorities.slice(20, 30)).size).toBeGreaterThan(1);
    });

    test('a priority:desc cursor of the old priority-and-id shape is a 422, never a page', async () => {
      const { owner } = await seedQueue();
      const pageOf = pagesOf(owner);
      const first = await pageOf('limit=25');
      const issued = JSON.parse(
        Buffer.from(first.next_cursor as string, 'base64url').toString('utf8'),
      ) as Json;
      expect(issued).toMatchObject({ l: 'admin.cases', s: 'priority:desc' });
      expect(issued.k).toMatch(/^[1-5],-?\d+$/);
      const forged = (k: unknown) =>
        Buffer.from(JSON.stringify({ ...issued, k })).toString('base64url');
      for (const cursor of [forged('5'), forged('5,'), forged(',1'), forged('5,1,2'), forged(5)]) {
        const res = await call(owner, 'GET', `/cases?claimed_by=me&limit=25&cursor=${cursor}`);
        expect(res.status).toBe(422);
        expect((await json(res)).errors).toEqual([expect.objectContaining({ path: 'cursor' })]);
      }
      // The deadline sort's cursors keep their single key.
      const deadline = await pageOf('limit=25&sort=sla_due_at:asc');
      const key = (
        JSON.parse(
          Buffer.from(deadline.next_cursor as string, 'base64url').toString('utf8'),
        ) as Json
      ).k;
      expect(key).toMatch(/^-?\d+$/);
    });
  });

  test('rule 13: a possible minor is worked first: claim-next takes it before an older, overdue offline case', async () => {
    const overdue = await reportCase({ country: 'QQ', reason: 'offline', dueMinutes: -30 });
    const minor = await reportCase({ country: 'QQ', reason: 'minor', dueMinutes: 60 });
    const next = async () => {
      const res = await call(heardIsland, 'POST', '/cases/claim-next', { kind: 'report', reason });
      expect(res.status).toBe(200);
      return (await json(res)).id;
    };
    // Priority before due time [OD-27]: minor 5 ahead of offline 4, however late the offline is.
    expect([await next(), await next()]).toEqual([minor.caseId, overdue.caseId]);
  });

  test('rule 13: two reviewers claiming next at once never get the same case', async () => {
    const one = await reportCase({ country: 'QQ', reason: 'minor', dueMinutes: 10 });
    const two = await reportCase({ country: 'QQ', reason: 'minor', dueMinutes: 20 });
    const [a, b] = await Promise.all([
      call(heardIsland, 'POST', '/cases/claim-next', { kind: 'report', reason }),
      call(heardIsland2, 'POST', '/cases/claim-next', { kind: 'report', reason }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const ids = [(await json(a)).id, (await json(b)).id];
    expect(new Set(ids).size).toBe(2);
    expect(ids.sort()).toEqual([one.caseId, two.caseId].sort());
  });

  test('rule 13: claim-next skips a case another transaction holds, without waiting for it', async () => {
    const first = await reportCase({ country: 'QQ', reason: 'minor', dueMinutes: 1 });
    const second = await reportCase({ country: 'QQ', reason: 'minor', dueMinutes: 2 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    // Another transaction holds the first case's row until released.
    const holder = database.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT id FROM moderation_cases WHERE id = ${first.caseId}::uuid FOR UPDATE`,
      );
      locked();
      await held;
    });
    await lockTaken;
    try {
      const answer = await Promise.race([
        call(heardIsland, 'POST', '/cases/claim-next', { kind: 'report', reason }),
        Bun.sleep(3_000).then(() => null),
      ]);
      // It answered at once, with the next case, while the first stayed locked.
      expect(answer?.status).toBe(200);
      expect((await json(answer!)).id).toBe(second.caseId);
    } finally {
      release();
      await holder;
    }
    expect(await caseOf(first.caseId)).toMatchObject({ status: 'queued' });
  });

  test('rule 15: a city scope sees no case and claims none', async () => {
    const kase = await reportCase();
    expect(await listIds(lagos)).toEqual([]);
    expect((await call(lagos, 'GET', `/cases/${kase.caseId}`)).status).toBe(404);
    expect(
      (await call(lagos, 'POST', '/cases/claim-next', { kind: 'report', reason })).status,
    ).toBe(404);
  });

  test("rule 15: an own scope (as SQL) sees only the admin's own claims", async () => {
    const mine = await reportCase({ claimedBy: other.adminId, claimedMinutesAgo: 1 });
    const theirs = await reportCase({ claimedBy: global.adminId, claimedMinutesAgo: 1 });
    const open = await reportCase();
    const seen = await database.db.execute<{ id: string }>(sql`
      SELECT id FROM moderation_cases
       WHERE id IN (${mine.caseId}::uuid, ${theirs.caseId}::uuid, ${open.caseId}::uuid)
         AND ${caseScopeSql([{ kind: 'own', value: null }], other.adminId)}`);
    expect(seen.map((row) => row.id)).toEqual([mine.caseId]);
    expect(
      (
        await database.db.execute<{ id: string }>(sql`
          SELECT id FROM moderation_cases WHERE id = ${open.caseId}::uuid
             AND ${caseScopeSql([{ kind: 'city', value: 'Lagos' }], other.adminId)}`)
      ).length,
    ).toBe(0);
  });

  test('rule 14: a live claim is 409; one idle past the timeout may be taken', async () => {
    const live = await reportCase({ claimedBy: other.adminId, claimedMinutesAgo: 5 });
    const res = await claim(global, live.caseId);
    expect(res.status).toBe(409);
    expect((await json(res)).type).toContain('already_claimed');
    const stale = await reportCase({ claimedBy: other.adminId, claimedMinutesAgo: 120 });
    expect((await claim(global, stale.caseId)).status).toBe(200);
    expect(await caseOf(stale.caseId)).toMatchObject({
      status: 'claimed',
      claimed_by: global.adminId,
    });
  });

  test('rule 15: a queue scope sees its unclaimed cases and own claims; others are 404', async () => {
    const open = await reportCase();
    const theirs = await reportCase({ claimedBy: other.adminId, claimedMinutesAgo: 1 });
    const mine = await reportCase();
    expect((await claim(reportQueue, mine.caseId)).status).toBe(200);
    const seen = await listIds(reportQueue);
    expect(seen).toEqual(expect.arrayContaining([open.caseId, mine.caseId]));
    expect(seen).not.toContain(theirs.caseId);
    expect((await call(reportQueue, 'GET', `/cases/${theirs.caseId}`)).status).toBe(404);
    // Another queue's reviewer sees no report case; a country scope only its country.
    expect(await listIds(mediaQueue)).not.toContain(open.caseId);
    expect((await call(mediaQueue, 'GET', `/cases/${open.caseId}`)).status).toBe(404);
    expect(await listIds(heardIsland)).not.toContain(open.caseId);
    expect(
      (await call(heardIsland, 'POST', `/cases/${open.caseId}/claim`, { reason })).status,
    ).toBe(404);
  });

  /**
   * A lost card dispute's chargeback review case, as the worker opens it (MOD-10 rule 23, P-0870):
   * a $9.75 web payment, its lost dispute and the `payment_risk` case on `disputes`.
   */
  const chargebackCase = async (country = 'NG') => {
    const memberId = await member(country);
    const [price] = await database.db.execute<{ id: string; product: number }>(sql`
      SELECT pr.id::text AS id, p.id::int AS product
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE pr.provider = 'flutterwave' AND pr.valid_to IS NULL ORDER BY p.id LIMIT 1`);
    const flw = `cas${run}${n}`;
    const [payment] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      VALUES (${memberId}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'flutterwave',
              ${flw}, ${`flutterwave:${flw}`}, 'purchase', 'succeeded', 975, 'card', 'sandbox')
      RETURNING id::text AS id`);
    const providerId = `cb${run}${n}`;
    const [dispute] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO disputes (transaction_id, provider_dispute_id, reason, amount_usd_cents, status,
                            closed_at)
      VALUES (${payment!.id}::uuid, ${providerId}, 'Synthetic chargeback', 975, 'lost', now())
      RETURNING id::text AS id`);
    const [kase] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority,
                                    country, sla_due_at)
      VALUES ('payment_risk', ${memberId}::uuid, 'disputes', ${dispute!.id}::uuid, 3, ${country},
              now() + interval '24 hours')
      RETURNING id::text AS id`);
    return {
      memberId,
      transactionId: payment!.id,
      disputeId: dispute!.id,
      providerId,
      caseId: kase!.id,
    };
  };

  test('rule 23 (P-0870): a chargeback review case lists on A14 with the dispute’s ids and amount and the suggested chargeback restriction; a report case has neither', async () => {
    const kase = await chargebackCase('GH');
    expect(await listIds(global, '&kind=payment_risk&country=GH')).toContain(kase.caseId);
    const res = await call(global, 'GET', `/cases/${kase.caseId}`);
    expect(res.status).toBe(200);
    const detail = await json(res);
    expect(detail).toMatchObject({
      id: kase.caseId,
      kind: 'payment_risk',
      status: 'queued',
      subject: { user_id: kase.memberId, erased: false },
      source_table: 'disputes',
      source_id: kase.disputeId,
      report: null,
      dispute: {
        dispute_id: kase.disputeId,
        provider_dispute_id: kase.providerId,
        transaction_id: kase.transactionId,
        amount_usd_cents: 975,
        status: 'lost',
        closed_at: expect.any(String),
      },
      suggestion: { action: 'restrict', source: 'chargeback', reason_code: 'chargeback' },
    });
    // The ids and amount only: no card data, no Flutterwave text.
    expect(Object.keys(detail.dispute as Json).sort()).toEqual([
      'amount_usd_cents',
      'closed_at',
      'dispute_id',
      'provider_dispute_id',
      'status',
      'transaction_id',
    ]);
    expect(JSON.stringify(detail)).not.toContain('Synthetic chargeback');
    const report = await reportCase({ country: 'GH' });
    expect(await json(await call(global, 'GET', `/cases/${report.caseId}`))).toMatchObject({
      dispute: null,
      suggestion: null,
    });
  });

  test('P-1043: a list row carries no subject country and no dispute block; the detail still does', async () => {
    // P-1043 (TRX-819): the queue never shows them, so only the audited detail answers them.
    const kase = await chargebackCase('GH');
    const res = await call(global, 'GET', '/cases?limit=100&kind=payment_risk&country=GH');
    expect(res.status).toBe(200);
    const row = ((await json(res)).items as Json[]).find((item) => item.id === kase.caseId);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('dispute');
    expect(Object.keys(row!.subject as Json).sort()).toEqual(['erased', 'nickname', 'user_id']);
    expect(row).toMatchObject({
      subject: { user_id: kase.memberId, erased: false },
      suggestion: { action: 'restrict', source: 'chargeback', reason_code: 'chargeback' },
    });
    const detail = await json(await call(global, 'GET', `/cases/${kase.caseId}`));
    expect(detail.dispute).toMatchObject({ dispute_id: kase.disputeId, amount_usd_cents: 975 });
    expect(detail.subject).toHaveProperty('country');
    expect(detail.subject).toHaveProperty('nickname');
  });

  test('rule 23 (P-0870): a moderator confirms the suggestion through the normal sanction path, sourced chargeback; a report case’s restriction is the moderator’s', async () => {
    const kase = await chargebackCase();
    expect((await claim(global, kase.caseId, sanctionApp)).status).toBe(200);
    const res = await decide(
      global,
      kase.caseId,
      {
        decision: 'restrict',
        reason_code: 'chargeback',
        member_message_key: 'sanction.chargeback',
        duration_hours: 24,
      },
      sanctionApp,
    );
    expect(res.status).toBe(200);
    expect(applied).toContainEqual({
      action: 'restrict',
      memberId: kase.memberId,
      restrictionSource: 'chargeback',
    });
    expect(await caseOf(kase.caseId)).toMatchObject({ status: 'decided', decision: 'restrict' });

    const report = await reportCase();
    expect((await claim(global, report.caseId, sanctionApp)).status).toBe(200);
    expect(
      (
        await decide(
          global,
          report.caseId,
          { decision: 'restrict', member_message_key: 'sanction.harassment', duration_hours: 24 },
          sanctionApp,
        )
      ).status,
    ).toBe(200);
    expect(applied).toContainEqual({ action: 'restrict', memberId: report.reported });
  });

  test('rule 23 (P-0870): dismissing a chargeback review case applies nothing', async () => {
    const kase = await chargebackCase();
    expect((await claim(global, kase.caseId, sanctionApp)).status).toBe(200);
    const before = applied.length;
    const res = await decide(
      global,
      kase.caseId,
      { decision: 'dismiss', reason_code: 'chargeback' },
      sanctionApp,
    );
    expect(res.status).toBe(200);
    expect(applied).toHaveLength(before);
    expect(await caseOf(kase.caseId)).toMatchObject({ status: 'decided', decision: 'dismiss' });
    const [restrictions] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM account_restrictions WHERE user_id = ${kase.memberId}::uuid`);
    expect(restrictions!.n).toBe(0);
  });

  test('rule 15 (P-0870): the payment_risk queue is its own: its reviewer sees and claims the case; the report queue’s gets 404', async () => {
    const kase = await chargebackCase();
    expect(await listIds(paymentQueue)).toContain(kase.caseId);
    expect(await listIds(reportQueue)).not.toContain(kase.caseId);
    expect((await call(reportQueue, 'GET', `/cases/${kase.caseId}`)).status).toBe(404);
    expect((await claim(paymentQueue, kase.caseId)).status).toBe(200);
  });

  test('A13 cases never show here (other queues are 404)', async () => {
    const userId = await member();
    const [media] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, sla_due_at)
      VALUES ('media_review', ${userId}::uuid, 'media_assets', uuid_v7(), now())
      RETURNING id::text AS id`);
    expect(await listIds(global)).not.toContain(media!.id);
    expect((await call(global, 'GET', `/cases/${media!.id}`)).status).toBe(404);
  });

  test("a support ticket's escalation case (P-0552) lists and shows on A14, with no report", async () => {
    const userId = await member('GH');
    const ticketId = crypto.randomUUID();
    const { caseRef } = await withAdminTx(database, (tx) =>
      supportTicketCases.open(tx, { ticketId, memberId: userId }),
    );
    expect(await listIds(global, '&country=GH')).toContain(caseRef);
    const res = await call(global, 'GET', `/cases/${caseRef}`);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      id: caseRef,
      kind: 'safety_escalation',
      status: 'queued',
      priority: CASE_PRIORITY.highest,
      country: 'GH',
      subject: { user_id: userId, erased: false },
      source_table: 'support_tickets',
      source_id: ticketId,
      report: null,
      claimed_by: null,
    });
  });

  test('the list filters and the detail: member.view is written for the subject', async () => {
    const harass = await reportCase({ reason: 'harass', country: 'GH' });
    expect(await listIds(global, '&country=GH&reason_key=harass')).toContain(harass.caseId);
    expect(await listIds(global, '&reason_key=fake&country=GH')).not.toContain(harass.caseId);
    expect(await listIds(global, '&human_within_1h=true&country=GH')).toContain(harass.caseId);
    expect(await listIds(global, '&claimed_by=me')).not.toContain(harass.caseId);
    const res = await call(global, 'GET', `/cases/${harass.caseId}`);
    expect(res.status).toBe(200);
    const detail = await json(res);
    expect(detail).toMatchObject({
      id: harass.caseId,
      kind: 'report',
      status: 'queued',
      priority: 5,
      subject: { user_id: harass.reported, erased: false },
      report: { reason_key: 'harass', severity: 5 },
      claimed_by: null,
      history: [],
      watchers: [],
      watching: false,
      age_check: null,
      qa: null,
    });
    const views = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_audit_log
       WHERE action = 'member.view' AND target_id = ${harass.reported}
         AND admin_id = ${global.adminId}::uuid`);
    expect(views[0]!.n).toBe(1);
  });

  test('the detail shows cases.history_items of the subject’s newest actions, read per request (P-1007)', async () => {
    const harass = await reportCase({ reason: 'harass', country: 'GH' });
    const acted = async (seconds: number) =>
      (
        await database.db.execute<{ id: string }>(sql`
          INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type,
                                          target_id, action, reason_code, created_at)
          VALUES ('admin', ${global.adminId}::uuid, ${harass.reported}::uuid, 'users',
                  ${harass.reported}::uuid, 'warn', 'harassment',
                  now() - make_interval(secs => ${seconds}))
          RETURNING id::text AS id`)
      )[0]!.id;
    const older = await acted(20);
    const newer = await acted(10);
    const history = async () =>
      ((await json(await call(global, 'GET', `/cases/${harass.caseId}`))).history as Json[]).map(
        (h) => h.id,
      );
    try {
      historyItems = 1;
      expect(await history()).toEqual([newer]);
      historyItems = 2;
      expect(await history()).toEqual([newer, older]);
    } finally {
      historyItems = 50;
    }
  });

  test('release: own claim back to the queue; someone else’s is 409', async () => {
    const kase = await reportCase();
    expect((await claim(global, kase.caseId)).status).toBe(200);
    expect((await call(other, 'POST', `/cases/${kase.caseId}/release`, { reason })).status).toBe(
      409,
    );
    const res = await call(global, 'POST', `/cases/${kase.caseId}/release`, { reason });
    expect(res.status).toBe(200);
    expect(await caseOf(kase.caseId)).toMatchObject({ status: 'queued', claimed_by: null });
    expect((await call(global, 'POST', `/cases/${kase.caseId}/release`, { reason })).status).toBe(
      409,
    );
    expect(await auditOf(kase.caseId)).toEqual(['case.claim', 'case.release']);
  });

  test('assign: to a reviewer whose scope covers the case, with a bell; else 422', async () => {
    const kase = await reportCase();
    spyScopes = true;
    expect(
      (
        await call(global, 'POST', `/cases/${kase.caseId}/assign`, {
          admin_id: mediaQueue.adminId,
          reason,
        })
      ).status,
    ).toBe(422);
    const res = await call(global, 'POST', `/cases/${kase.caseId}/assign`, {
      admin_id: reportQueue.adminId,
      reason,
    });
    expect(res.status).toBe(200);
    expect(await caseOf(kase.caseId)).toMatchObject({
      status: 'claimed',
      claimed_by: reportQueue.adminId,
      assigned_by: global.adminId,
    });
    const bells = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_notifications
       WHERE admin_id = ${reportQueue.adminId}::uuid AND type = 'case.assigned'
         AND link = ${`/safety/cases/${kase.caseId}`}`);
    expect(bells[0]!.n).toBeGreaterThanOrEqual(1);
    expect(await auditOf(kase.caseId)).toEqual(['case.assign']);
    // The assignee now holds it: another reviewer cannot decide it.
    expect((await decide(global, kase.caseId, { decision: 'dismiss' })).status).toBe(409);
    // P-1396: both assigns read the target's scopes with no transaction open.
    spyScopes = false;
    expect(openDuringScopes.length).toBeGreaterThanOrEqual(2);
    expect(openDuringScopes.every((n) => n === 0)).toBe(true);
  });

  test('assign: never to an admin who is not active (422 not_allowed)', async () => {
    const kase = await reportCase();
    const res = await call(global, 'POST', `/cases/${kase.caseId}/assign`, {
      admin_id: resting.adminId,
      reason,
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await json(res))).toContain('not_allowed');
    expect(await caseOf(kase.caseId)).toMatchObject({ status: 'queued', claimed_by: null });
  });

  test('rule 20: a ban sent for approval answers 202 and keeps the case claimed', async () => {
    const kase = await reportCase();
    expect((await claim(global, kase.caseId, banApp)).status).toBe(200);
    const res = await decide(
      global,
      kase.caseId,
      { decision: 'ban', member_message_key: 'sanction.harassment' },
      banApp,
    );
    expect(res.status).toBe(202);
    const body = await json(res);
    expect(body.status).toBe('pending');
    const [row] = await database.db.execute<{ status: string; pending: string | null }>(sql`
      SELECT status::text AS status, pending_approval_id::text AS pending
        FROM moderation_cases WHERE id = ${kase.caseId}::uuid`);
    expect(row).toEqual({ status: 'claimed', pending: body.approval_id as string });
    expect(await reportOf(kase.reportId)).toMatchObject({ status: 'open', notified: false });
    expect(await auditOf(kase.caseId)).toEqual(['case.claim', 'case.decide']);
  });

  test('rules 18 and 21: dismiss closes the case and the report, writes the ledger, sends no N22', async () => {
    const kase = await reportCase();
    expect((await claim(global, kase.caseId)).status).toBe(200);
    const res = await decide(global, kase.caseId, { decision: 'dismiss', note: 'no breach' });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      id: kase.caseId,
      status: 'decided',
      decision: 'dismiss',
    });
    expect(await reportOf(kase.reportId)).toEqual({
      status: 'dismissed',
      resolution_code: 'harassment',
      resolved: true,
      notified: false,
    });
    const ledger = await database.db.execute<Json>(sql`
      SELECT action::text AS action, reason_code, note FROM moderation_actions
       WHERE case_id = ${kase.caseId}::uuid`);
    expect([...ledger]).toEqual([
      { action: 'dismiss', reason_code: 'harassment', note: 'no breach' },
    ]);
    expect(await n22Of(kase.reporter)).toBe(0);
    expect(await auditOf(kase.caseId)).toEqual(['case.claim', 'case.decide']);
    expect(decidedHook).toContainEqual({ caseId: kase.caseId, decision: 'dismiss' });
    // Decided: no second decision, no claim.
    expect((await decide(global, kase.caseId, { decision: 'dismiss' })).status).toBe(409);
    expect((await claim(global, kase.caseId)).status).toBe(409);
  });

  test('GAP-MOD09-76: a macro_id must be an active safety macro of the same decision', async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    const macro = async (name: string, decision: string, active: boolean) =>
      (
        await database.db.execute<{ id: string }>(sql`
          INSERT INTO admin_macros (domain, name, decision, reason_code, is_active)
          VALUES ('safety', ${`${name} ${tag}`}, ${decision}::moderation_action_t, 'harassment',
                  ${active})
          RETURNING id::text AS id`)
      )[0]!.id;
    const dismissMacro = await macro('Dismiss', 'dismiss', true);
    const warnMacro = await macro('Warn', 'warn', true);
    const retired = await macro('Retired dismiss', 'dismiss', false);
    // A support macro of the same decision, active: not a safety macro.
    const [support] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO admin_macros (domain, name, decision, reason_code, body, is_active)
      VALUES ('support', ${`Support dismiss ${tag}`}, 'dismiss'::moderation_action_t, 'harassment',
              '{"en": "Thanks"}'::jsonb, true)
      RETURNING id::text AS id`);
    const kase = await reportCase();
    expect((await claim(global, kase.caseId)).status).toBe(200);
    for (const macroId of [warnMacro, retired, support!.id, crypto.randomUUID()]) {
      const refused = await decide(global, kase.caseId, { decision: 'dismiss', macro_id: macroId });
      expect(refused.status).toBe(422);
      expect(JSON.stringify(await json(refused))).toContain('macro_id');
    }
    expect(await caseOf(kase.caseId)).toMatchObject({ status: 'claimed' });
    const res = await decide(global, kase.caseId, { decision: 'dismiss', macro_id: dismissMacro });
    expect(res.status).toBe(200);
    const [ledger] = await database.db.execute<{ macro_id: string }>(sql`
      SELECT macro_id::text AS macro_id FROM moderation_actions
       WHERE case_id = ${kase.caseId}::uuid`);
    expect(ledger).toEqual({ macro_id: dismissMacro });
    // The ledger keeps the used macro; the three never used go.
    await database.db.execute(sql`
      DELETE FROM admin_macros
       WHERE id IN (${warnMacro}::uuid, ${retired}::uuid, ${support!.id}::uuid)`);
  });

  test('GAP-MOD09-40: a sanction answers 503 without MOD-05 and changes nothing', async () => {
    const kase = await reportCase();
    expect((await claim(global, kase.caseId)).status).toBe(200);
    const res = await decide(global, kase.caseId, {
      decision: 'restrict',
      member_message_key: 'sanction.harassment',
    });
    expect(res.status).toBe(503);
    expect((await json(res)).type).toContain('dependency_unavailable');
    expect(await caseOf(kase.caseId)).toMatchObject({ status: 'claimed', decision: null });
    expect(await reportOf(kase.reportId)).toMatchObject({ status: 'open' });
  });

  test('rule 18: an applied sanction actions the report and queues N22 to the reporter', async () => {
    const kase = await reportCase();
    expect((await claim(global, kase.caseId, sanctionApp)).status).toBe(200);
    // A sanction needs the member's message key.
    expect((await decide(global, kase.caseId, { decision: 'restrict' }, sanctionApp)).status).toBe(
      422,
    );
    const res = await decide(
      global,
      kase.caseId,
      { decision: 'restrict', member_message_key: 'sanction.harassment', duration_hours: 24 },
      sanctionApp,
    );
    expect(res.status).toBe(200);
    expect(applied).toContainEqual({ action: 'restrict', memberId: kase.reported });
    expect(await caseOf(kase.caseId)).toMatchObject({ status: 'decided', decision: 'restrict' });
    expect(await reportOf(kase.reportId)).toEqual({
      status: 'actioned',
      resolution_code: 'harassment',
      resolved: true,
      notified: true,
    });
    expect(await n22Of(kase.reporter)).toBeGreaterThanOrEqual(1);
    expect(await n22Of(kase.reported)).toBe(0);
  });

  test('rule 26: a sanction off the ladder needs a reason; a stale ladder version is refused', async () => {
    const ladder = {
      version: 9,
      categories: Object.fromEntries(
        SANCTION_CATEGORIES.map((category) => [
          category,
          {
            lookback_days: null,
            steps:
              category === 'minor'
                ? [{ action: 'ban' }]
                : [{ action: 'warn' }, { action: 'restrict', duration_hours: 24 }],
          },
        ]),
      ),
    };
    await withRemoteConfigForTest({ 'safety.sanctions_ladder': ladder }, async () => {
      const kase = await reportCase();
      expect((await claim(global, kase.caseId, sanctionApp)).status).toBe(200);
      const restrict = {
        decision: 'restrict',
        member_message_key: 'sanction.harassment',
        duration_hours: 24,
      };
      // No earlier sanction: the ladder suggests a warning, so a restriction needs a reason.
      const refused = await decide(global, kase.caseId, restrict, sanctionApp);
      expect(refused.status).toBe(422);
      expect(JSON.stringify(await json(refused))).toContain('off_ladder_reason');
      // A ladder that moved on since the reviewer read it.
      expect(
        (await decide(global, kase.caseId, { ...restrict, ladder_version: 8 }, sanctionApp)).status,
      ).toBe(409);
      expect(await caseOf(kase.caseId)).toMatchObject({ status: 'claimed' });
      const ok = await decide(
        global,
        kase.caseId,
        { ...restrict, ladder_version: 9, off_ladder_reason: 'threats in three chats' },
        sanctionApp,
      );
      expect(ok.status).toBe(200);
      expect(applied.at(-1)).toEqual({
        action: 'restrict',
        memberId: kase.reported,
        suggested: 'warn',
        offLadderReason: 'threats in three chats',
      });
      // On the ladder, no reason is asked.
      const next = await reportCase();
      expect((await claim(global, next.caseId, sanctionApp)).status).toBe(200);
      expect(
        (
          await decide(
            global,
            next.caseId,
            { decision: 'warn', member_message_key: 'sanction.harassment' },
            sanctionApp,
          )
        ).status,
      ).toBe(200);
      expect(applied.at(-1)).toEqual({
        action: 'warn',
        memberId: next.reported,
        suggested: 'warn',
      });
    });
  });

  test('P-1200 (GAP-MOD09-89): the ladder read is decide’s own suggestion per reason, in rule 15’s scope, with no claim; not audited', async () => {
    const ladder = {
      version: 9,
      categories: Object.fromEntries(
        SANCTION_CATEGORIES.map((category) => [
          category,
          {
            lookback_days: null,
            steps:
              category === 'minor'
                ? [{ action: 'ban' }]
                : [{ action: 'warn' }, { action: 'restrict', duration_hours: 24 }],
          },
        ]),
      ),
    };
    await withRemoteConfigForTest({ 'safety.sanctions_ladder': ladder }, async () => {
      const kase = await reportCase();
      const path = `/cases/${kase.caseId}/ladder`;
      type Item = { reason_code: string; suggestion: unknown };
      const read = async (who = global) => {
        const res = await call(who, 'GET', path);
        expect(res.status).toBe(200);
        return (await json(res)) as { ladder_version: number; items: Item[] };
      };
      const harassment = (body: { items: Item[] }) =>
        body.items.find((item) => item.reason_code === 'harassment')!.suggestion;

      // Unclaimed: every reason of /cases/reasons, in its order, with the ladder's version.
      const audited = [await auditOf(kase.caseId), await auditOf(kase.reported)];
      const first = await read();
      expect(first.ladder_version).toBe(9);
      const reasons = (await json(await call(global, 'GET', '/cases/reasons'))) as {
        items: { code: string }[];
      };
      expect(first.items.map((item) => item.reason_code)).toEqual(
        reasons.items.map((reason) => reason.code),
      );
      expect(harassment(first)).toEqual({ step: { action: 'warn' }, prior: 0 });

      // An earlier harassment warning moves the member one step on.
      await database.db.execute(sql`
        INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type,
                                        target_id, action, reason_code)
        VALUES ('admin', ${global.adminId}::uuid, ${kase.reported}::uuid, 'users',
                ${kase.reported}::uuid, 'warn', 'harassment')`);
      expect(harassment(await read())).toEqual({
        step: { action: 'restrict', duration_hours: 24 },
        prior: 1,
      });
      // A plain read: no audit row for the case or the member.
      expect([await auditOf(kase.caseId), await auditOf(kase.reported)]).toEqual(audited);

      // Decide agrees: the suggested restriction, with the version read, needs no reason.
      expect((await claim(global, kase.caseId, sanctionApp)).status).toBe(200);
      const decided = await decide(
        global,
        kase.caseId,
        {
          decision: 'restrict',
          member_message_key: 'sanction.harassment',
          duration_hours: 24,
          ladder_version: 9,
        },
        sanctionApp,
      );
      expect(decided.status).toBe(200);
      expect(applied.at(-1)).toMatchObject({ action: 'restrict', suggested: 'restrict' });

      // Rule 15: the report queue's reviewer reads it; another queue or country does not.
      const other = await reportCase();
      expect((await call(reportQueue, 'GET', `/cases/${other.caseId}/ladder`)).status).toBe(200);
      expect((await call(mediaQueue, 'GET', `/cases/${other.caseId}/ladder`)).status).toBe(404);
      expect((await call(heardIsland, 'GET', `/cases/${other.caseId}/ladder`)).status).toBe(404);
      expect((await call(global, 'GET', `/cases/${crypto.randomUUID()}/ladder`)).status).toBe(404);
      // It is for deciding: cases.read alone is refused.
      const reader = await makeAdmin('ladderreader', { kind: 'global' }, ['cases.read']);
      expect((await call(reader, 'GET', `/cases/${other.caseId}/ladder`)).status).toBe(403);

      // A case with no member has nothing to suggest.
      await database.db.execute(sql`
        UPDATE moderation_cases SET subject_user_id = NULL WHERE id = ${other.caseId}::uuid`);
      expect(await json(await call(global, 'GET', `/cases/${other.caseId}/ladder`))).toEqual({
        ladder_version: 9,
        items: [],
      });
    });
  });

  test('GAP-MOD09-41: decisions with no owning command, and unknown reasons, are 422', async () => {
    const kase = await reportCase();
    expect((await claim(global, kase.caseId)).status).toBe(200);
    const refund = await decide(global, kase.caseId, { decision: 'refund' });
    expect(refund.status).toBe(422);
    expect(JSON.stringify(await json(refund))).toContain('not_allowed');
    expect(
      (await decide(global, kase.caseId, { decision: 'dismiss', reason_code: 'not_a_reason' }))
        .status,
    ).toBe(422);
    expect(await caseOf(kase.caseId)).toMatchObject({ status: 'claimed' });
  });

  test('P-0807, P-0819, P-0827: the reasons a decision may give, open to cases.claim, macros.manage or reports.action, each with the decisions the server accepts', async () => {
    const res = await call(global, 'GET', '/cases/reasons');
    expect(res.status).toBe(200);
    const { items } = (await json(res)) as {
      items: {
        code: string;
        category: string;
        member_message_key: string | null;
        allowed_actions: string[];
      }[];
    };
    // Every active sanction reason, in the catalogue's order, and nothing else.
    const rows = await database.db.execute<{
      code: string;
      category: string;
      member_message_key: string | null;
    }>(sql`
      SELECT code, category, member_message_key FROM decision_reasons
       WHERE domain = 'sanction' AND is_active ORDER BY sort, code`);
    expect(items.map((item) => item.code)).toEqual(rows.map((row) => row.code));
    for (const item of items) expect(item.allowed_actions).toEqual(caseReasonDecisions(item));
    // Rule 15 in the picker too: an under-18 reason is a ban (or dismiss / escalate) only.
    const minor = items.filter((item) => item.category === 'minor');
    expect(minor.length).toBeGreaterThan(0);
    for (const item of minor) expect(item.allowed_actions).toEqual(['dismiss', 'ban', 'escalate']);
    // cases.claim alone is enough: the `/cases/{id}` read guard does not run on this path.
    const claimer = await makeAdmin('reasonsclaimer', { kind: 'global' }, ['cases.claim']);
    expect((await call(claimer, 'GET', '/cases/reasons')).status).toBe(200);
    // …while a case itself still needs cases.read: the read guard skips only the exact segment.
    expect((await call(claimer, 'GET', `/cases/${crypto.randomUUID()}`)).status).toBe(403);
    for (const near of ['reasonsx', 'Reasons', 'reasons%20', 'xreasons', 'reasons.']) {
      const answer = await call(claimer, 'GET', `/cases/${near}`);
      expect({ near, status: answer.status }).toEqual({ near, status: 403 });
    }
    // The router decodes the path, so an encoded `reasons` is this same route, under the same
    // cases.claim guard: the skip and the route agree on what the segment is.
    expect((await call(claimer, 'GET', '/cases/%72easons')).status).toBe(200);
    const readerOnly = await makeAdmin('reasonsreadonly', { kind: 'global' }, ['cases.read']);
    expect((await call(readerOnly, 'GET', '/cases/%72easons')).status).toBe(403);
    // P-0819: macros.manage alone too, for the safety macro editor; still not a case.
    const editor = await makeAdmin('reasonseditor', { kind: 'global' }, ['macros.manage']);
    expect((await call(editor, 'GET', '/cases/reasons')).status).toBe(200);
    expect((await call(editor, 'GET', `/cases/${crypto.randomUUID()}`)).status).toBe(403);
    // P-0827: reports.action alone too, for a report's resolution code; still not a case.
    const resolver = await makeAdmin('reasonsresolver', { kind: 'global' }, ['reports.action']);
    expect((await call(resolver, 'GET', '/cases/reasons')).status).toBe(200);
    expect((await call(resolver, 'GET', `/cases/${crypto.randomUUID()}`)).status).toBe(403);
    // Holding none of them, there is nothing to decide, edit or resolve, so no reasons.
    const reader = await makeAdmin('reasonsreader', { kind: 'global' }, ['cases.read']);
    const refused = await call(reader, 'GET', '/cases/reasons');
    expect(refused.status).toBe(403);
    expect(JSON.stringify(await json(refused))).toContain('permission');
  });

  test('events go to cases.read, scoped: case.claimed, case.updated and queue.counts', async () => {
    const kase = await reportCase();
    published.length = 0;
    expect((await claim(global, kase.caseId)).status).toBe(200);
    expect((await decide(global, kase.caseId, { decision: 'dismiss' })).status).toBe(200);
    expect(published.map((e) => e.type)).toEqual([
      'case.claimed',
      'queue.counts',
      'case.updated',
      'queue.counts',
    ]);
    expect(new Set(published.map((e) => e.permission))).toEqual(new Set(['cases.read']));
    expect(published[0]!.data).toEqual({
      queue: 'report',
      case_ids: [kase.caseId],
      media_id: null,
      claimed_by: global.adminId,
    });
    expect(published[2]!.data).toEqual({
      queue: 'report',
      case_ids: [kase.caseId],
      status: 'decided',
    });
  });
});

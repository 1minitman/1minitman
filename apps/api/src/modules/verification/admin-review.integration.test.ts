import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { createEntitlementResolver } from '@1minitman/entitlements';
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
import { createAccountSignal } from '../member-administration';
import { postgresEntitlementSource } from '../member-identity';
import { createQueueRegistry } from '../review-queue';
import { banRequesterFrom, createBadgeReviewModule, MEMBER_BAN_ACTION } from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-06-API-07 on PostgreSQL: A12 (plan §4.1 admin rows; rules 13–19), on the shared review
// queue (TRX-206). Every row is synthetic and this run's own (its members, applications, cases),
// removed after where the append-only ledger allows; assertions read only those rows.

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string; sessionId: string };
type Json = Record<string, unknown>;

const ALL_STEPS = '{phone,consent,photo,face_check,about,vibe,media,pay}';

describe.skipIf(!url)('A12 badge review on PostgreSQL', () => {
  let database: Database;
  /** The member API's pool, for the entitlements read (P-0960). */
  let memberDatabase: Database;
  /** `ent:{user_id}` stand-in, and the frames sent to members' sockets (P-0960). */
  const entCache = new Map<string, string>();
  const frames: { memberId: string; type: string }[] = [];
  let access: AdminAccess;
  let banAccess: AdminAccess;
  let app: ReturnType<typeof createApp>;
  /** The same API with a stand-in `member.ban` executor, as once MOD-05-API-06 (#403) lands. */
  let banApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  /** Rule 19: vendor references seeded on every application; no answer may carry one. */
  const secrets: string[] = [];
  const answers: string[] = [];
  let global: Who;
  let other: Who;
  let ghana: Who;
  let queueOnly: Who;
  let banner: Who;
  let noBadges: Who;
  let n = 0;

  const makeAdmin = async (
    label: string,
    scope: { kind: string; value?: string },
    permissions: string[] = ['badges.review'],
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_badge_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A12 badge review test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
      }
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Reviewer',
          displayName: `Reviewer ${label}`,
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
      sessionId: issued.sessionId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  const member = async (country = 'NG') => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email) VALUES (${`badge.${run}.${n}@example.test`})
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Badge${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(row!.id, country);
    members.push(row!.id);
    return row!.id;
  };

  /** A paid `black_badge` transaction (MOD-10's row, as the fake reads it). */
  const transaction = async (userId: string, status = 'succeeded') => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      SELECT ${userId}::uuid, p.id, pr.id, 'google_play', ${`gp-${run}-${n}-${crypto.randomUUID()}`},
             ${`k-${crypto.randomUUID()}`}, 'purchase', ${status}::transaction_status_t, 100, 'store',
             'sandbox'
        FROM products p JOIN prices pr ON pr.product_id = p.id AND pr.provider = 'google_play'
       WHERE p.code = 'black_badge'
       LIMIT 1
      RETURNING id::text AS id`);
    return row!.id;
  };

  /** A submitted application as `badge.autodecide` leaves it, with its case and its checks. */
  const application = async (
    options: {
      country?: string;
      status?: string;
      paid?: 'succeeded' | 'refunded' | 'pending';
      caseStatus?: 'queued' | 'claimed' | 'decided';
      claimedBy?: string;
      slaHours?: number;
      auto?: boolean;
      sampled?: boolean;
      livenessPending?: boolean;
      noCase?: boolean;
    } = {},
  ) => {
    const country = options.country ?? 'NG';
    const userId = await member(country);
    const txId = await transaction(userId, options.paid);
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO badge_applications (user_id, status, steps_done, current_step, trigger_surface,
                                      payment_transaction_id, submitted_at, sla_due_at,
                                      auto_decided, risk_score, decided_at)
      VALUES (${userId}::uuid, ${options.status ?? 'submitted'}::badge_status_t,
              ${ALL_STEPS}::badge_step_t[], 'pay', 'like',
              ${txId}::uuid, now() - interval '1 hour',
              now() + make_interval(hours => ${options.slaHours ?? 23}), ${options.auto ?? false},
              0.1200,
              ${['approved', 'not_approved'].includes(options.status ?? '') ? sql`now()` : sql`NULL`})
      RETURNING id::text AS id`);
    const appId = row!.id;
    let caseId: string | null = null;
    if (!options.noCase) {
      const status = options.caseStatus ?? 'queued';
      const [kase] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      sla_due_at, status, claimed_by, claimed_at, decided_at,
                                      decision, auto_decided, sampled_for_qa)
        VALUES ('badge_review', ${userId}::uuid, 'badge_applications', ${appId}::uuid, ${country},
                now() + make_interval(hours => ${options.slaHours ?? 23}),
                ${status}::case_status_t, ${options.claimedBy ?? null}::uuid,
                ${options.claimedBy ? sql`now()` : sql`NULL`},
                ${status === 'decided' ? sql`now()` : sql`NULL`},
                ${status === 'decided' ? sql`'approve_badge'::moderation_action_t` : sql`NULL`},
                ${options.auto ?? false}, ${options.sampled ?? false})
        RETURNING id::text AS id`);
      caseId = kase!.id;
    }
    const sessionRef = `aws-session-${crypto.randomUUID()}`;
    const vendorRef = `aws-ref-${crypto.randomUUID()}`;
    secrets.push(sessionRef, vendorRef);
    await database.db.execute(sql`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status,
                                     badge_application_id, completed_at)
      VALUES (${userId}::uuid, 'aws_rekognition', ${sessionRef}, 1,
              ${options.livenessPending ? 'pending' : 'pass'}::verification_result_t, ${appId}::uuid,
              ${options.livenessPending ? sql`NULL` : sql`now()`})`);
    await database.db.execute(sql`
      INSERT INTO verification_records (user_id, kind, vendor, vendor_ref, result, score,
                                        reason_codes, badge_application_id)
      VALUES (${userId}::uuid, 'liveness', 'aws_rekognition', ${vendorRef}, 'pass', 0.9800,
              '{}'::text[], ${appId}::uuid)`);
    await database.db.execute(sql`
      INSERT INTO phone_numbers (user_id, e164, country, number_type, verified_at)
      VALUES (${userId}::uuid,
              ${`+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`},
              'NG', 'mobile', now())`);
    return { userId, appId, caseId, txId };
  };

  const makeApp = (adminAccess: AdminAccess) => {
    const base = testAppDeps();
    return createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(adminAccess.ports) },
        adminAccess: { readMe: adminAccess.readMe },
        badgeReview: {
          review: createBadgeReviewModule({
            database,
            config: {
              getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback),
            } as never,
            ban: banRequesterFrom(adminAccess),
            signal: createAccountSignal({
              del: (key) => Promise.resolve(entCache.delete(key)),
              publishToUser: (memberId, frame) => {
                frames.push({ memberId, type: frame.type });
                return Promise.resolve();
              },
              logger: base.logger,
            }),
            logger: base.logger,
            registry: createQueueRegistry(),
          }),
          scopesOf: (adminId: string, permission: string) =>
            adminScopes(database, adminId, permission),
          adminChecks: adminAccess.ports,
        },
      },
    });
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    memberDatabase = createDatabase({
      url: process.env.DATABASE_URL ?? '',
      surface: 'member',
      appEnv: 'local',
      max: 1,
    });
    access = createAdminAccess({ appEnv: 'local', database });
    banAccess = createAdminAccess({ appEnv: 'local', database });
    if (!banAccess.approvalRegistry.get(MEMBER_BAN_ACTION)) {
      // A stand-in for MOD-05-API-06's executor (#403): it is asked, never approved here.
      banAccess.approvalRegistry.register({
        action: MEMBER_BAN_ACTION,
        permissionKey: 'users.ban',
        targetType: 'user',
        parse: (change) => change as Record<string, unknown>,
        current: () => Promise.resolve({ status: 'active' }),
        execute: () => Promise.resolve({ before: null, after: null }),
      });
    }
    global = await makeAdmin('global', { kind: 'global' });
    other = await makeAdmin('other', { kind: 'global' });
    ghana = await makeAdmin('ghana', { kind: 'country', value: 'GH' });
    queueOnly = await makeAdmin('queue', { kind: 'queue', value: 'badge_review' });
    banner = await makeAdmin('banner', { kind: 'global' }, ['badges.review', 'users.ban']);
    noBadges = await makeAdmin('nobadge', { kind: 'global' }, ['media.moderate']);
    app = makeApp(access);
    banApp = makeApp(banAccess);
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          // `moderation_actions` is append-only (its trigger refuses even the ON DELETE SET NULL
          // of a deleted case or member), so rows the ledger points at stay, synthetic and unread.
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          await tx.execute(sql`
            DELETE FROM moderation_cases c WHERE c.subject_user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`);
          await tx.execute(sql`
            DELETE FROM admin_approvals WHERE target_id = ANY(${ids}::text[])
               AND action = ${MEMBER_BAN_ACTION}`);
          await tx.execute(sql`
            DELETE FROM badge_applications b WHERE b.user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = b.user_id)`);
          await tx.execute(sql`
            DELETE FROM refunds r USING transactions t
             WHERE r.transaction_id = t.id AND t.user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = t.user_id)`);
          await tx.execute(sql`
            DELETE FROM transactions t WHERE t.user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = t.user_id)`);
          await tx.execute(sql`
            DELETE FROM users u WHERE u.id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)
               AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = u.id)
               AND NOT EXISTS (SELECT 1 FROM consent_records r WHERE r.user_id = u.id)`);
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
    await memberDatabase.close();
    await database.close();
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = async (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    options: { on?: ReturnType<typeof createApp>; key?: string } = {},
  ) => {
    const res = await (options.on ?? app).request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': options.key ?? crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    answers.push(await res.clone().text());
    return res;
  };
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'checked against the badge rules';
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);
  const appState = async (appId: string) => {
    const [row] = await database.db.execute<Json>(sql`
      SELECT a.status::text AS status, a.fix_step::text AS fix_step, a.refund_id::text AS refund_id,
             a.reviewer_admin_id::text AS reviewer, a.decided_at IS NOT NULL AS decided,
             a.decision_reason_code AS reason_code, a.member_message_key, a.is_fraud,
             a.current_step::text AS current_step, a.steps_done::text[] AS steps_done,
             u.is_verified, u.verified_at IS NOT NULL AS has_verified_at, u.role::text AS role,
             c.status::text AS case_status, c.decision::text AS case_decision,
             c.decided_at IS NOT NULL AS case_decided, c.pending_approval_id::text AS approval_id
        FROM badge_applications a JOIN users u ON u.id = a.user_id
        LEFT JOIN moderation_cases c ON c.source_id = a.id AND c.kind = 'badge_review'
       WHERE a.id = ${appId}::uuid`);
    return row!;
  };
  const actionsOf = async (appId: string) =>
    (
      await database.db.execute<{
        action: string;
        reason_code: string;
        case_id: string | null;
      }>(sql`
        SELECT action::text AS action, reason_code, case_id::text AS case_id FROM moderation_actions
         WHERE target_id = ${appId}::uuid ORDER BY created_at, id`)
    ).map((row) => [row.action, row.reason_code, row.case_id !== null]);
  const noticesOf = async (userId: string) =>
    (
      await database.db.execute<{ template_code: string }>(sql`
        SELECT DISTINCT template_code FROM notifications WHERE user_id = ${userId}::uuid`)
    ).map((row) => row.template_code);
  const refundsOf = async (txId: string | null) =>
    database.db.execute<Json>(sql`
      SELECT id::text AS id, reason::text AS reason, status, initiated_by::text AS initiated_by,
             amount_usd_cents::int AS amount_usd_cents
        FROM refunds WHERE transaction_id = ${txId}::uuid`);
  const grantsOf = async (userId: string) =>
    (
      await database.db.execute<{ source: string; grants_verified: boolean }>(sql`
        SELECT source::text AS source, grants_verified FROM entitlement_grants
         WHERE user_id = ${userId}::uuid`)
    ).map((row) => [row.source, row.grants_verified]);

  const fix = {
    decision: 'needs_fix',
    fix_step: 'photo',
    reason_code: 'photo_filter',
    member_message_key: 'badge.fix.photo_filter',
    reason,
  };
  const refusal = {
    decision: 'not_approved',
    reason_code: 'identity',
    member_message_key: 'badge.not_approved.identity',
    reason,
  };
  const fraud = {
    decision: 'not_approved',
    reason_code: 'fraud_ban_evasion',
    member_message_key: 'badge.not_approved.identity',
    is_fraud: true,
    also_ban: true,
    reason: 'the face matches a banned account',
  };

  test('queue: sla_due_at ascending in scope, filters, 404 outside scope, 403 without badges.review', async () => {
    const late = await application({ slaHours: 40 });
    const soon = await application({ slaHours: 2 });
    const overdue = await application({
      slaHours: -1,
      caseStatus: 'claimed',
      claimedBy: other.adminId,
    });
    const ghanaian = await application({ country: 'GH' });
    const ids = (body: Json) => (body.items as Json[]).map((item) => item.id);
    const all = await json(await call(global, 'GET', '/badges/queue?limit=100'));
    const mine = ids(all).filter((id) =>
      [late.appId, soon.appId, overdue.appId, ghanaian.appId].includes(id as string),
    );
    expect(mine).toEqual([overdue.appId, soon.appId, ghanaian.appId, late.appId]);
    const first = (all.items as Json[]).find((item) => item.id === overdue.appId)!;
    expect(first).toMatchObject({
      member_id: overdue.userId,
      status: 'submitted',
      country: 'NG',
      claimed_by: other.adminId,
      case_id: overdue.caseId,
      auto_decided: false,
    });

    const filtered = async (query: string) =>
      ids(await json(await call(global, 'GET', `/badges/queue?limit=100&${query}`))).filter((id) =>
        [late.appId, soon.appId, overdue.appId, ghanaian.appId].includes(id as string),
      );
    expect(await filtered('overdue=true')).toEqual([overdue.appId]);
    expect(await filtered('claimed=true')).toEqual([overdue.appId]);
    expect(await filtered('claimed=false&country=NG')).toEqual([soon.appId, late.appId]);
    expect(await filtered('sort=submitted_at&country=GH')).toEqual([ghanaian.appId]);

    // A country-scoped reviewer sees their country only; a queue scope sees the badge queue.
    expect(ids(await json(await call(ghana, 'GET', '/badges/queue?limit=100')))).toContain(
      ghanaian.appId,
    );
    expect(ids(await json(await call(ghana, 'GET', '/badges/queue?limit=100')))).not.toContain(
      soon.appId,
    );
    expect(ids(await json(await call(queueOnly, 'GET', '/badges/queue?limit=100')))).toContain(
      soon.appId,
    );
    expect((await call(ghana, 'GET', `/badges/${soon.appId}`)).status).toBe(404);
    expect((await call(ghana, 'POST', `/badges/${soon.appId}/claim`)).status).toBe(404);
    expect((await call(ghana, 'GET', `/badges/${ghanaian.appId}`)).status).toBe(200);
    const denied = await call(noBadges, 'GET', '/badges/queue');
    expect(denied.status).toBe(403);
    expect(await json(denied)).toMatchObject({ reason: 'permission', permission: 'badges.review' });
    expect((await call(noBadges, 'POST', `/badges/${soon.appId}/claim`)).status).toBe(403);
  });

  test('detail: the review screen, masked, audited as badge.view; unknown is 404', async () => {
    const { appId, userId, caseId, txId } = await application();
    await database.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code)
      VALUES (${userId}::uuid, 'biometric', 'granted', '1.0', 'B3')`);
    const res = await call(global, 'GET', `/badges/${appId}`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({
      application: { id: appId, status: 'submitted', trigger_surface: 'like' },
      member_id: userId,
      risk_score: '0.1200',
      case: { id: caseId, status: 'queued', qa_verdict: null, pending_approval_id: null },
      member: { nickname: expect.any(String), country: 'NG', phone: { country: 'NG' } },
      payment: { transaction_id: txId, status: 'succeeded', provider: 'google_play' },
      consent: { version: '1.0' },
      liveness: [
        { attempt_no: 1, status: 'pass', sent_to_manual_review: false, video_deleted: false },
      ],
      checks: [{ kind: 'liveness', result: 'pass', score: '0.9800', reason_codes: [] }],
    });
    expect((body.member as Json).age).toBeGreaterThan(18);
    expect(((body.member as Json).phone as Json).masked).toMatch(/^\+234\*\*\*[0-9]{2}$/);
    expect(await auditOf(appId)).toEqual(['badge.view']);
    expect((await call(global, 'GET', `/badges/${crypto.randomUUID()}`)).status).toBe(404);
  });

  test('claim: in review and audited badge.claim; another reviewer gets 409 naming the holder', async () => {
    const { appId, caseId } = await application();
    const res = await call(global, 'POST', `/badges/${appId}/claim`);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      application: { id: appId, status: 'in_review' },
      claimed_by: global.adminId,
      case: { id: caseId, status: 'claimed', claimed_by: global.adminId },
    });
    // The holder claims again (renewed); another reviewer is refused with the holder's name.
    expect((await call(global, 'POST', `/badges/${appId}/claim`)).status).toBe(200);
    const taken = await call(other, 'POST', `/badges/${appId}/claim`);
    expect(taken.status).toBe(409);
    expect(await json(taken)).toMatchObject({
      reason: 'already_claimed',
      detail: 'Already claimed by Reviewer global',
    });
    expect(await auditOf(appId)).toEqual(['badge.claim', 'badge.claim']);
    // A claim idle past `cases.claim_timeout_minutes` can be taken (rule 17).
    await database.db.execute(sql`
      UPDATE moderation_cases SET claimed_at = now() - interval '31 minutes'
       WHERE id = ${caseId}::uuid`);
    expect((await call(other, 'POST', `/badges/${appId}/claim`)).status).toBe(200);
    // Nothing to review: a decided case is not claimable.
    const decided = await application({ status: 'approved', caseStatus: 'decided' });
    expect(await json(await call(global, 'POST', `/badges/${decided.appId}/claim`))).toMatchObject({
      reason: 'illegal_state',
    });
  });

  test('API gate (P-0991): two reviewers claim one application at once: one holds it, the other gets 409', async () => {
    const { appId, caseId } = await application();
    const answers = await Promise.all([
      call(global, 'POST', `/badges/${appId}/claim`),
      call(other, 'POST', `/badges/${appId}/claim`),
    ]);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = answers[0]!.status === 200 ? global : other;
    const refused = await json(answers.find((res) => res.status === 409)!);
    expect(refused).toMatchObject({ reason: 'already_claimed' });
    const [kase] = await database.db.execute<{ status: string; claimed_by: string }>(sql`
      SELECT status::text AS status, claimed_by FROM moderation_cases WHERE id = ${caseId}::uuid`);
    expect(kase).toEqual({ status: 'claimed', claimed_by: winner.adminId });
    expect(await auditOf(appId)).toEqual(['badge.claim']);
  });

  test('claim next takes the oldest unclaimed application in scope', async () => {
    // Older than every other row of the database's queue, so it is the oldest in any scope.
    const oldest = await application({ country: 'GH', slaHours: -10_000 });
    const held = await application({
      country: 'GH',
      slaHours: -20_000,
      caseStatus: 'claimed',
      claimedBy: other.adminId,
    });
    const res = await call(ghana, 'POST', '/badges/claim-next');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({
      application: { id: oldest.appId, status: 'in_review' },
      claimed_by: ghana.adminId,
    });
    expect((body.application as Json).id).not.toBe(held.appId);
    expect(await auditOf(oldest.appId)).toEqual(['badge.claim']);
    // Out of the reviewer's scope nothing is taken: a country with no cases answers 404.
    const nowhere = await makeAdmin('nowhere', { kind: 'country', value: 'QV' });
    expect((await call(nowhere, 'POST', '/badges/claim-next')).status).toBe(404);
  });

  describe('P-1211: the queue and claim-next follow CASE_QUEUE_ORDER (GAP-MOD04-26)', () => {
    // QO, a reserved test code no other api suite uses, so only this block's applications list.
    const QO = 'QO';
    /**
     * 55 submitted applications (one member each: a member has one open application), their cases
     * in QO and claimed by `other` (so claim-next passes them over): every priority 1–5, SLAs on an
     * 11-slot grid from 2.5 hours overdue, so ties in priority and SLA (broken by the application
     * id) are common and SLA order differs from queue order. Seeded once for the block.
     */
    const seedQueue = async () => {
      const users = await database.db.execute<{ id: string }>(sql`
        INSERT INTO users (email)
        SELECT ${`badge.${run}.p1211.`} || i || '@example.test' FROM generate_series(0, 54) AS i
        RETURNING id::text AS id`);
      members.push(...users.map((row) => row.id));
      const ids = sql`${`{${users.map((row) => row.id).join(',')}}`}::uuid[]`;
      await database.db.execute(sql`
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents, payment_method,
                                  environment)
        SELECT u.id, p.id, pr.id, 'google_play', 'gp-p1211-' || u.id, 'k-p1211-' || u.id,
               'purchase', 'succeeded', 100, 'store', 'sandbox'
          FROM unnest(${ids}) AS u(id)
          JOIN products p ON p.code = 'black_badge'
          JOIN LATERAL (SELECT id FROM prices WHERE product_id = p.id AND provider = 'google_play'
                         LIMIT 1) pr ON true`);
      await database.db.execute(sql`
        WITH a AS (
          INSERT INTO badge_applications (user_id, status, steps_done, current_step,
                                          payment_transaction_id, submitted_at, sla_due_at)
          SELECT t.user_id, 'submitted', ${ALL_STEPS}::badge_step_t[], 'pay', t.id,
                 now() - interval '1 hour', now() + interval '1 day'
            FROM transactions t WHERE t.user_id = ANY(${ids})
          RETURNING id, user_id)
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      priority, sla_due_at, status, claimed_by, claimed_at)
        SELECT 'badge_review', k.user_id, 'badge_applications', k.id, ${QO}, 1 + (k.i * 7) % 5,
               date_trunc('minute', now()) + ((k.i * 13) % 11 - 5) * interval '30 minutes',
               'claimed', ${other.adminId}::uuid, now()
          FROM (SELECT a.*, row_number() OVER (ORDER BY a.id) - 1 AS i FROM a) k`);
      const ordered = await database.db.execute<{ id: string; priority: number }>(sql`
        SELECT b.id::text AS id, c.priority FROM badge_applications b
          JOIN moderation_cases c ON c.source_id = b.id AND c.kind = 'badge_review'
         WHERE b.user_id = ANY(${ids})
         ORDER BY c.priority DESC, c.sla_due_at ASC, b.id ASC`);
      return {
        expected: ordered.map((row) => row.id),
        priorities: ordered.map((row) => row.priority),
      };
    };
    let seeded: ReturnType<typeof seedQueue> | undefined;
    const seedOnce = () => (seeded ??= seedQueue());
    const pageOf = async (query: string) => {
      const res = await call(global, 'GET', `/badges/queue?country=${QO}&${query}`);
      expect(res.status).toBe(200);
      return json(res);
    };
    const idsOf = (page: Json) => (page.items as Json[]).map((item) => item.id as string);

    /** Walks every page forwards, then back from the last page; returns both, page by page. */
    const walk = async (idsOf: (page: Json) => string[]) => {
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

    test('sla_due_at (the default) lists by priority, then SLA, then the application id', async () => {
      const { expected, priorities } = await seedOnce();
      const page = await pageOf('limit=100');
      expect(idsOf(page)).toEqual(expected);
      expect(idsOf(await pageOf('limit=100&sort=sla_due_at'))).toEqual(expected);
      expect(priorities[0]).toBe(5);
      expect(priorities.at(-1)).toBe(1);
      expect(page.has_more).toBe(false);
    });

    test('pages of 25 cross priority boundaries forwards and backwards, each application once', async () => {
      const { expected, priorities } = await seedOnce();
      const { forward, backward } = await walk(idsOf);
      expect(forward.map((ids) => ids.length)).toEqual([25, 25, 5]);
      expect(forward.flat()).toEqual(expected);
      expect(new Set(forward.flat()).size).toBe(55);
      expect(backward).toEqual(forward.slice(0, -1));
      // The pages break inside runs of one priority and cross from one priority to the next.
      expect(new Set(priorities.slice(20, 30)).size).toBeGreaterThan(1);
    });

    test('a cursor of the old SLA-only key is a 422, never a page', async () => {
      await seedOnce();
      const first = await pageOf('limit=25');
      const issued = JSON.parse(
        Buffer.from(first.next_cursor as string, 'base64url').toString('utf8'),
      ) as Json;
      expect(issued).toMatchObject({ l: 'admin.badge_queue', s: 'sla_due_at' });
      expect(issued.k).toMatch(/^[1-5],-?\d+$/);
      const old = Buffer.from(
        JSON.stringify({ ...issued, k: String(issued.k).split(',')[1] }),
      ).toString('base64url');
      const res = await call(global, 'GET', `/badges/queue?country=${QO}&limit=25&cursor=${old}`);
      expect(res.status).toBe(422);
      expect((await json(res)).errors).toEqual([expect.objectContaining({ path: 'cursor' })]);
    });

    test('claim-next takes the highest priority first, before an older, overdue case', async () => {
      const reviewer = await makeAdmin('qoreviewer', { kind: 'country', value: QO });
      // The block's other QO cases are live claims of `other`, so claim-next passes them over.
      // Three queued: one overdue at the default priority, two at 5 due later.
      const overdue = await application({ country: QO, slaHours: -48 });
      const later = await application({ country: QO, slaHours: 30 });
      const sooner = await application({ country: QO, slaHours: 20 });
      await database.db.execute(sql`
        UPDATE moderation_cases SET priority = 5
         WHERE id = ANY(${`{${later.caseId},${sooner.caseId}}`}::uuid[])`);
      const next = async () => {
        const res = await call(reviewer, 'POST', '/badges/claim-next');
        expect(res.status).toBe(200);
        return ((await json(res)).application as Json).id;
      };
      expect([await next(), await next(), await next()]).toEqual([
        sooner.appId,
        later.appId,
        overdue.appId,
      ]);
      expect((await call(reviewer, 'POST', '/badges/claim-next')).status).toBe(404);
    });
  });

  test('release: back to the queue and audited badge.release; only the holder releases', async () => {
    const { appId, caseId } = await application();
    await call(global, 'POST', `/badges/${appId}/claim`);
    const foreign = await call(other, 'POST', `/badges/${appId}/release`);
    expect(foreign.status).toBe(409);
    expect(await json(foreign)).toMatchObject({ reason: 'already_claimed' });
    const res = await call(global, 'POST', `/badges/${appId}/release`);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      claimed_by: null,
      case: { id: caseId, status: 'queued', claimed_by: null },
    });
    expect(await json(await call(global, 'POST', `/badges/${appId}/release`))).toMatchObject({
      reason: 'illegal_state',
    });
    expect(await auditOf(appId)).toEqual(['badge.claim', 'badge.release']);
  });

  test('approve: approved, verified, ACTIVE, badge grant, case decided, ledger, N12, audited', async () => {
    const { appId, userId } = await application();
    const res = await call(global, 'POST', `/badges/${appId}/decide`, {
      decision: 'approve',
      note: 'all checks pass',
      reason,
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      application: { status: 'approved' },
      decision: { reviewer_admin_id: global.adminId, note: 'all checks pass', refund_id: null },
      case: { status: 'decided', decision: 'approve_badge' },
    });
    expect(await appState(appId)).toMatchObject({
      status: 'approved',
      decided: true,
      reviewer: global.adminId,
      is_verified: true,
      has_verified_at: true,
      role: 'ACTIVE',
      case_status: 'decided',
      case_decision: 'approve_badge',
      case_decided: true,
    });
    expect(await grantsOf(userId)).toEqual([['badge', true]]);
    expect(await actionsOf(appId)).toEqual([['approve_badge', 'approve_badge', true]]);
    expect(await noticesOf(userId)).toEqual(['N12']);
    expect(await auditOf(appId)).toEqual(['badge.approve']);
    // Decided: a second decision is refused.
    expect(
      await json(
        await call(global, 'POST', `/badges/${appId}/decide`, { decision: 'approve', reason }),
      ),
    ).toMatchObject({ reason: 'illegal_state' });
  });

  test("approve: the member's entitlements show the badge straight after (GAP-MOD06-18, P-0960)", async () => {
    const { appId, userId } = await application();
    const entitlements = createEntitlementResolver({
      source: postgresEntitlementSource(memberDatabase),
      cache: {
        get: (key) => Promise.resolve(entCache.get(key) ?? null),
        set: (key, value) => {
          entCache.set(key, value);
          return Promise.resolve();
        },
      },
    });
    // Read and cached before the decision, as a member's app would have it.
    expect((await entitlements.resolve(userId))?.isVerified).toBe(false);
    const res = await call(global, 'POST', `/badges/${appId}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(res.status).toBe(200);
    expect((await entitlements.resolve(userId))?.isVerified).toBe(true);
    expect(frames.filter((f) => f.memberId === userId)).toEqual([
      { memberId: userId, type: 'entitlements.changed' },
    ]);
  });

  test('a needs-fix decision sends no entitlements signal (P-0960)', async () => {
    const fixed = await application();
    await call(global, 'POST', `/badges/${fixed.appId}/decide`, fix);
    expect(frames.filter((f) => f.memberId === fixed.userId)).toEqual([]);
  });

  test('needs fix: one step to redo, no charge, N13, audited badge.needs_fix; bad input refused', async () => {
    const { appId, userId } = await application();
    const bad = async (body: Json) => {
      const res = await call(global, 'POST', `/badges/${appId}/decide`, body);
      expect(res.status).toBe(422);
      return ((await json(res)).errors as Json[]).map((e) => `${e.path}:${e.code}`);
    };
    expect(await bad({ ...fix, fix_step: 'pay' })).toEqual(['fix_step:not_allowed']);
    expect(await bad({ decision: 'needs_fix', reason })).toEqual([
      'reason_code:required',
      'member_message_key:required',
      'fix_step:required',
    ]);
    expect(await bad({ ...fix, reason_code: 'identity' })).toEqual(['reason_code:not_allowed']);
    expect(await bad({ ...fix, member_message_key: 'badge.not_approved.other' })).toEqual([
      'member_message_key:not_allowed',
    ]);
    const res = await call(global, 'POST', `/badges/${appId}/decide`, fix);
    expect(res.status).toBe(200);
    const state = await appState(appId);
    expect(state).toMatchObject({
      status: 'needs_fix',
      fix_step: 'photo',
      current_step: 'photo',
      reason_code: 'photo_filter',
      member_message_key: 'badge.fix.photo_filter',
      refund_id: null,
      is_verified: false,
      role: 'PENDING_REVIEW',
      case_status: 'decided',
      case_decision: 'badge_needs_fix',
    });
    expect(state.steps_done).not.toContain('photo');
    expect(state.steps_done).toContain('pay');
    expect(await actionsOf(appId)).toEqual([['badge_needs_fix', 'photo_filter', true]]);
    expect(await noticesOf(userId)).toEqual(['N13']);
    expect(await auditOf(appId)).toEqual(['badge.needs_fix']);
  });

  test('not approved: BASIC, N29, case decided, audited badge.not_approve; refund_id left null', async () => {
    const { appId, userId } = await application();
    const res = await call(global, 'POST', `/badges/${appId}/decide`, refusal);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ decision: { refund_id: null, is_fraud: false } });
    expect(await appState(appId)).toMatchObject({
      status: 'not_approved',
      refund_id: null,
      is_fraud: false,
      is_verified: false,
      role: 'BASIC',
      case_status: 'decided',
      case_decision: 'reject_badge',
    });
    expect(await actionsOf(appId)).toEqual([['reject_badge', 'identity', true]]);
    expect(await noticesOf(userId)).toEqual(['N29']);
    expect(await auditOf(appId)).toEqual(['badge.not_approve']);
    expect(body.ban_requested).toBeUndefined();
  });

  test('decide never refunds: refunds are the worker job badge.refund (rule 15)', async () => {
    // At the module boundary: nothing the module exports can refund. MOD-06-API-05 (P-0415) adds
    // the read-only `BadgePayment` port its plan requires (a paid purchase and a refund's state);
    // it refunds nothing, so only refund names are checked (coordinator, 15 Dec 2026).
    expect(Object.keys(await import('./index')).filter((name) => /refund/i.test(name))).toEqual([]);
    const { appId, txId } = await application();
    const res = await call(global, 'POST', `/badges/${appId}/decide`, refusal);
    expect(res.status).toBe(200);
    expect(await appState(appId)).toMatchObject({ status: 'not_approved', refund_id: null });
    // No refunds row for the application's transaction, nor any row naming the application.
    expect((await refundsOf(txId)).length).toBe(0);
    const [named] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM refunds WHERE idempotency_key LIKE ${`%${appId}%`}`);
    expect(named!.n).toBe(0);
    // A re-verification refusal is decided the same way (its no-refund rule is the worker's).
    const again = await application();
    await database.db.execute(sql`
      INSERT INTO reverification_requests (user_id, requested_by, reason_code, badge_application_id)
      VALUES (${again.userId}::uuid, ${global.adminId}::uuid, 'identity', ${again.appId}::uuid)`);
    expect((await call(global, 'POST', `/badges/${again.appId}/decide`, refusal)).status).toBe(200);
    expect(await appState(again.appId)).toMatchObject({ status: 'not_approved', refund_id: null });
    expect((await refundsOf(again.txId)).length).toBe(0);
  });

  test('not approved for fraud: no refund or notice; also ban without users.ban: decision kept, cause permission', async () => {
    const { appId, userId, txId } = await application();
    const res = await call(global, 'POST', `/badges/${appId}/decide`, fraud, { on: banApp });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      application: { status: 'not_approved' },
      decision: { is_fraud: true, refund_id: null },
      ban_requested: false,
      ban_cause: 'permission',
      ban_approval_id: null,
    });
    expect(await appState(appId)).toMatchObject({
      status: 'not_approved',
      is_fraud: true,
      refund_id: null,
      role: 'BASIC',
      approval_id: null,
    });
    expect(await noticesOf(userId)).toEqual([]);
    expect((await refundsOf(txId)).length).toBe(0);
    expect(await auditOf(appId)).toEqual(['badge.not_approve']);
    expect(await auditOf(userId)).toEqual([]);
  });

  test('also ban with users.ban: the member.ban approval is asked, or unavailable while no executor is registered', async () => {
    // This branch's API: whichever applies, robustly (MOD-05-API-06's executor, #403).
    const plain = await application();
    const res = await call(banner, 'POST', `/badges/${plain.appId}/decide`, fraud);
    expect(res.status).toBe(200);
    const body = await json(res);
    if (access.approvalRegistry.get(MEMBER_BAN_ACTION)) {
      expect(body).toMatchObject({ ban_requested: true, ban_cause: null });
      expect(await auditOf(plain.userId)).toEqual(['member.ban.request']);
    } else {
      expect(body).toMatchObject({
        ban_requested: false,
        ban_cause: 'unavailable',
        ban_approval_id: null,
      });
      expect(await auditOf(plain.userId)).toEqual([]);
    }
    expect(await appState(plain.appId)).toMatchObject({ status: 'not_approved', is_fraud: true });
    expect(await auditOf(plain.appId)).toEqual(['badge.not_approve']);

    // With the executor registered: asked, its id recorded on the case and in the answer.
    const asked = await application();
    const withBan = await call(banner, 'POST', `/badges/${asked.appId}/decide`, fraud, {
      on: banApp,
    });
    expect(withBan.status).toBe(200);
    const answer = await json(withBan);
    expect(answer).toMatchObject({ ban_requested: true, ban_cause: null });
    const approvalId = answer.ban_approval_id as string;
    expect(approvalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(answer.case).toMatchObject({ pending_approval_id: approvalId });
    expect(await appState(asked.appId)).toMatchObject({ approval_id: approvalId });
    expect(await auditOf(asked.appId)).toEqual(['badge.not_approve']);
    expect(await auditOf(asked.userId)).toEqual(['member.ban.request']);
    // Linking the approval to the case is an admin write of its own, audited (MOD-01 rule 37).
    expect(await auditOf((answer.case as { id: string }).id)).toEqual(['badge.ban.link']);
    // A stale re-auth: `users.ban` needs MFA within the window, so nothing is asked.
    await database.db
      .update(adminSessions)
      .set({ reauthAt: new Date(Date.now() - 3_600_000) })
      .where(eq(adminSessions.id, banner.sessionId));
    const again = await application();
    const stale = await call(banner, 'POST', `/badges/${again.appId}/decide`, fraud, {
      on: banApp,
    });
    expect(await json(stale)).toMatchObject({ ban_requested: false, ban_cause: 'reauth_required' });
    expect(await appState(again.appId)).toMatchObject({
      status: 'not_approved',
      approval_id: null,
    });
  });

  // The ban authority is checked in a scope covering the member (review of #412): users.ban held
  // only for another country never lends the reviewer a ban for this member.
  test('also ban with users.ban scoped to another country: decision kept, cause permission, no approval', async () => {
    const reviewer = await makeAdmin('ghbanner', { kind: 'global' });
    await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_badge_ghban_${letters}`,
          name: 'Test Ghana ban',
          description: 'A12 badge review test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values({ roleId: role!.id, permissionKey: 'users.ban' });
      await tx.insert(adminUserRoles).values({
        adminId: reviewer.adminId,
        roleId: role!.id,
        scopeKind: 'country',
        scopeValue: 'GH',
      });
    });
    const { appId, userId } = await application(); // a Nigerian member
    const res = await call(reviewer, 'POST', `/badges/${appId}/decide`, fraud, { on: banApp });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      ban_requested: false,
      ban_cause: 'permission',
      ban_approval_id: null,
    });
    expect(await appState(appId)).toMatchObject({
      status: 'not_approved',
      is_fraud: true,
      approval_id: null,
    });
    expect(await auditOf(userId)).toEqual([]);
  });

  // A decided application is not reviewable (review of #412): a second decision, with another
  // Idempotency-Key, is refused and changes nothing.
  test('a second decide on a decided application: 409 illegal_state, nothing changes', async () => {
    const { appId, userId } = await application();
    const first = await call(global, 'POST', `/badges/${appId}/decide`, refusal);
    expect(first.status).toBe(200);
    const second = await call(global, 'POST', `/badges/${appId}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(second.status).toBe(409);
    expect(await json(second)).toMatchObject({ reason: 'illegal_state' });
    expect(await appState(appId)).toMatchObject({ status: 'not_approved' });
    expect(await auditOf(appId)).toEqual(['badge.not_approve']);
    expect(await actionsOf(appId)).toHaveLength(1);
    expect(await noticesOf(userId)).toEqual(['N29']);

    // The application's own status guards decide, even when a case is still open (a decided
    // application next to a queued case): the case alone does not make it reviewable.
    const stale = await application({ status: 'approved', caseStatus: 'queued' });
    const again = await call(global, 'POST', `/badges/${stale.appId}/decide`, refusal);
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ reason: 'illegal_state' });
    expect(await appState(stale.appId)).toMatchObject({ status: 'approved' });
    expect(await auditOf(stale.appId)).toEqual([]);
    expect(await actionsOf(stale.appId)).toHaveLength(0);
    expect(await noticesOf(stale.userId)).toEqual([]);
  });

  test('decide refuses while a vendor result is pending (409) or the payment is missing (402)', async () => {
    const pending = await application({ livenessPending: true });
    const waiting = await call(global, 'POST', `/badges/${pending.appId}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(waiting.status).toBe(409);
    expect(await json(waiting)).toMatchObject({ reason: 'vendor_result_pending' });
    for (const paid of ['pending', 'refunded'] as const) {
      const unpaid = await application({ paid });
      const res = await call(global, 'POST', `/badges/${unpaid.appId}/decide`, refusal);
      expect(res.status).toBe(402);
      expect(await json(res)).toMatchObject({ reason: 'payment_required' });
      expect(await appState(unpaid.appId)).toMatchObject({ status: 'submitted', refund_id: null });
    }
    // Held by another reviewer: refused with the holder's name; nothing changes.
    const held = await application({ caseStatus: 'claimed', claimedBy: other.adminId });
    const claimed = await call(global, 'POST', `/badges/${held.appId}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(claimed.status).toBe(409);
    expect(await json(claimed)).toMatchObject({ reason: 'already_claimed' });
    expect(await auditOf(pending.appId)).toEqual([]);
    expect(await auditOf(held.appId)).toEqual([]);
  });

  test('decide replays with the same Idempotency-Key: one decision, one notice, the same answer', async () => {
    const { appId, userId, txId } = await application();
    const key = crypto.randomUUID();
    const first = await call(global, 'POST', `/badges/${appId}/decide`, refusal, { key });
    const second = await call(global, 'POST', `/badges/${appId}/decide`, refusal, { key });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(await first.text());
    expect(await auditOf(appId)).toEqual(['badge.not_approve']);
    expect(await actionsOf(appId)).toEqual([['reject_badge', 'identity', true]]);
    expect(await noticesOf(userId)).toEqual(['N29']);
    expect((await refundsOf(txId)).length).toBe(0);
  });

  test('QA list and verdict: sampled auto-decisions; disagree needs a reason; audited badge.qa.*', async () => {
    const sampled = await application({
      status: 'approved',
      caseStatus: 'decided',
      auto: true,
      sampled: true,
    });
    const unsampled = await application({ status: 'approved', caseStatus: 'decided', auto: true });
    const list = await json(await call(global, 'GET', '/badges/qa?limit=100'));
    const items = list.items as Json[];
    expect(items.find((item) => item.id === sampled.appId)).toMatchObject({
      case_id: sampled.caseId,
      auto_decided: true,
      status: 'approved',
    });
    expect(items.some((item) => item.id === unsampled.appId)).toBe(false);
    expect(
      ((await json(await call(ghana, 'GET', '/badges/qa?limit=100'))).items as Json[]).some(
        (item) => item.id === sampled.appId,
      ),
    ).toBe(false);

    const noReason = await call(global, 'POST', `/badges/qa/${sampled.caseId}/verdict`, {
      verdict: 'disagree',
    });
    expect(noReason.status).toBe(422);
    expect(await json(noReason)).toMatchObject({
      errors: [{ path: 'reason', code: 'required' }],
    });
    const res = await call(global, 'POST', `/badges/qa/${sampled.caseId}/verdict`, {
      verdict: 'disagree',
      reason: 'the face match score is too low',
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      case_id: sampled.caseId,
      verdict: 'disagree',
      recorded_at: expect.any(String),
    });
    const [qa] = await database.db.execute<Json>(sql`
      SELECT qa_verdict, qa_by::text AS qa_by, qa_at IS NOT NULL AS has_at, qa_reason
        FROM moderation_cases WHERE id = ${sampled.caseId}::uuid`);
    expect(qa).toEqual({
      qa_verdict: 'disagree',
      qa_by: global.adminId,
      has_at: true,
      qa_reason: 'the face match score is too low',
    });
    expect(await auditOf(sampled.caseId!)).toEqual(['badge.qa.disagree']);
    // Recorded once; a case not sampled is not a QA case; out of scope is 404.
    expect(
      await json(
        await call(global, 'POST', `/badges/qa/${sampled.caseId}/verdict`, { verdict: 'agree' }),
      ),
    ).toMatchObject({ reason: 'illegal_state' });
    expect(
      await json(
        await call(global, 'POST', `/badges/qa/${unsampled.caseId}/verdict`, { verdict: 'agree' }),
      ),
    ).toMatchObject({ reason: 'illegal_state' });
    const agreed = await application({
      status: 'approved',
      caseStatus: 'decided',
      auto: true,
      sampled: true,
    });
    expect(
      (await call(ghana, 'POST', `/badges/qa/${agreed.caseId}/verdict`, { verdict: 'agree' }))
        .status,
    ).toBe(404);
    expect(
      (await call(global, 'POST', `/badges/qa/${agreed.caseId}/verdict`, { verdict: 'agree' }))
        .status,
    ).toBe(200);
    expect(await auditOf(agreed.caseId!)).toEqual(['badge.qa.agree']);
  });

  test('rule 19: no answer carries a liveness vendor session id or vendor reference', async () => {
    // Every answer of the tests above, plus each read again with every seeded row in place.
    const one = await application();
    await call(global, 'GET', `/badges/${one.appId}`);
    await call(global, 'GET', '/badges/queue?limit=100');
    await call(global, 'GET', '/badges/qa?limit=100');
    await call(global, 'POST', `/badges/${one.appId}/claim`);
    await call(global, 'POST', `/badges/${one.appId}/decide`, { decision: 'approve', reason });
    expect(secrets.length).toBeGreaterThan(10);
    const leaks = answers.flatMap((answer) => secrets.filter((secret) => answer.includes(secret)));
    expect(leaks).toEqual([]);
    expect(
      answers.some((answer) => /vendor_session|vendor_ref|video_(url|ref|key)/i.test(answer)),
    ).toBe(false);
  });
});

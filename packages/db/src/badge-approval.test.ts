import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { approvalRefusal, approveBadgeApplication, badgeApprovedDedupeKey } from './badge-approval';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';
import { withAdminTx, withWorkerTx } from './transactions';

// The Black Badge approval shared by A12's decide route and `badge.autodecide` (P-0427; MOD-06
// rule 13).

describe('approvalRefusal (MOD-06 rule 13)', () => {
  const admin = { kind: 'admin', adminId: 'a1' } as const;
  const system = { kind: 'system' } as const;
  const open = (status: string, claimedBy: string | null = null) => ({
    id: 'c1',
    status,
    claimed_by: claimedBy,
  });

  test('a waiting application with its case held by the decider goes on', () => {
    expect(approvalRefusal('in_review', open('claimed', 'a1'), admin)).toBeNull();
    expect(approvalRefusal('submitted', open('queued'), system)).toBeNull();
  });

  test('a missing or decided application, or no open case, is refused', () => {
    expect(approvalRefusal(null, null, admin)).toEqual({ ok: false, reason: 'not_found' });
    for (const status of ['draft', 'needs_fix', 'approved', 'not_approved']) {
      expect(approvalRefusal(status, open('queued'), system)).toEqual({
        ok: false,
        reason: 'not_reviewable',
        status,
      });
    }
    expect(approvalRefusal('submitted', null, system)).toEqual({
      ok: false,
      reason: 'no_open_case',
    });
    expect(approvalRefusal('submitted', open('decided'), system)).toEqual({
      ok: false,
      reason: 'no_open_case',
    });
  });

  test('a reviewer must hold the claim; the system never takes a claimed case', () => {
    expect(approvalRefusal('in_review', open('queued'), admin)).toEqual({
      ok: false,
      reason: 'case_not_held',
      claimedBy: null,
    });
    expect(approvalRefusal('in_review', open('claimed', 'a2'), admin)).toEqual({
      ok: false,
      reason: 'case_not_held',
      claimedBy: 'a2',
    });
    expect(approvalRefusal('in_review', open('claimed', 'a1'), system)).toEqual({
      ok: false,
      reason: 'case_not_held',
      claimedBy: 'a1',
    });
  });

  test('one dedupe key per application', () => {
    expect(badgeApprovedDedupeKey('app-1')).toBe('badge:app-1:approved');
  });
});

const workerUrl = process.env.WORKER_DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: workerUrl, ADMIN_DATABASE_URL: adminUrl });

describe.skipIf(!ready)('approveBadgeApplication() on PostgreSQL', () => {
  let worker: Database;
  let adminDb: Database;
  let adminId = '';
  const members: string[] = [];
  const run = crypto.randomUUID().slice(0, 8);
  let n = 0;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    adminDb = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 2 });
    const [admin] = await worker.sql<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`approve.${run}@1minit.com`}, 'Synthetic Reviewer', 'approve', 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id`;
    adminId = admin!.id;
  });

  afterAll(async () => {
    // `moderation_actions` is append-only (its trigger refuses even ON DELETE SET NULL), so the
    // rows an approval's ledger row points at stay, synthetic and unread.
    await worker.sql`
      DELETE FROM moderation_cases c WHERE c.subject_user_id = ANY(${members})
         AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`;
    await worker.sql`
      DELETE FROM badge_applications b WHERE b.user_id = ANY(${members})
         AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = b.user_id)`;
    await worker.sql`
      DELETE FROM transactions t WHERE t.user_id = ANY(${members})
         AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = t.user_id)`;
    await worker.sql`
      DELETE FROM users u WHERE u.id = ANY(${members})
         AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)`;
    await worker.close();
    await adminDb.close();
  });

  /** A submitted application as `badge.autodecide` leaves it, with its case. */
  const application = async (
    options: { status?: string; caseStatus?: 'queued' | 'claimed' | null } = {},
  ) => {
    n += 1;
    const [member] = await worker.sql<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`approve.${run}.${n}@example.test`}, 'NG')
      RETURNING id`;
    const userId = member!.id;
    members.push(userId);
    // A paid `black_badge` transaction: a submitted application carries one.
    const [paid] = await worker.sql<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      SELECT ${userId}, p.id, pr.id, 'google_play', ${`gp-approve-${crypto.randomUUID()}`},
             ${`k-${crypto.randomUUID()}`}, 'purchase', 'succeeded', 100, 'store', 'sandbox'
        FROM products p JOIN prices pr ON pr.product_id = p.id AND pr.provider = 'google_play'
       WHERE p.code = 'black_badge'
       LIMIT 1
      RETURNING id`;
    const status = options.status ?? 'submitted';
    const fix = status === 'needs_fix';
    const [app] = await worker.sql<{ id: string }[]>`
      INSERT INTO badge_applications (user_id, status, current_step, payment_transaction_id,
                                      submitted_at, sla_due_at, fix_step, decision_reason_code,
                                      member_message_key)
      VALUES (${userId}, ${status}::badge_status_t, 'pay', ${paid!.id},
              ${status === 'draft' ? null : worker.sql`now() - interval '1 hour'`},
              now() + interval '23 hours', ${fix ? 'photo' : null},
              ${fix ? 'photo_filter' : null}, ${fix ? 'badge.fix.photo_filter' : null})
      RETURNING id`;
    const appId = app!.id;
    let caseId: string | null = null;
    const caseStatus = options.caseStatus === undefined ? 'queued' : options.caseStatus;
    if (caseStatus) {
      const [kase] = await worker.sql<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      sla_due_at, status, claimed_by, claimed_at)
        VALUES ('badge_review', ${userId}, 'badge_applications', ${appId}, 'NG',
                now() + interval '23 hours', ${caseStatus}::case_status_t,
                ${caseStatus === 'claimed' ? adminId : null},
                ${caseStatus === 'claimed' ? worker.sql`now()` : null})
        RETURNING id`;
      caseId = kase!.id;
    }
    return { userId, appId, caseId };
  };

  /** Every side effect of rule 13, read back. */
  const stateOf = async (userId: string, appId: string) => {
    const [row] = await worker.sql<Record<string, unknown>[]>`
      SELECT a.status::text AS status, a.decided_at IS NOT NULL AS decided,
             a.reviewer_admin_id AS reviewer, a.auto_decided, a.fix_step::text AS fix_step,
             a.decision_note, a.is_fraud,
             u.is_verified, u.verified_at IS NOT NULL AS has_verified_at, u.role::text AS role,
             c.status::text AS case_status, c.decision::text AS case_decision,
             c.decided_at IS NOT NULL AS case_decided, c.auto_decided AS case_auto
        FROM badge_applications a JOIN users u ON u.id = a.user_id
        LEFT JOIN moderation_cases c ON c.source_id = a.id AND c.kind = 'badge_review'
       WHERE a.id = ${appId}`;
    const grants = await worker.sql<Record<string, unknown>[]>`
      SELECT source::text AS source, source_id, grants_verified, admin_id
        FROM entitlement_grants WHERE user_id = ${userId}`;
    const actions = await worker.sql<Record<string, unknown>[]>`
      SELECT case_id, actor_kind::text AS actor_kind, admin_id, target_user_id, target_type,
             action::text AS action, reason_code, note
        FROM moderation_actions WHERE target_id = ${appId} ORDER BY created_at, id`;
    const roles = await worker.sql<Record<string, unknown>[]>`
      SELECT to_role::text AS to_role, reason, actor_kind::text AS actor_kind, admin_id
        FROM role_history WHERE user_id = ${userId} ORDER BY id`;
    return { app: row!, grants: [...grants], actions: [...actions], roles: [...roles] };
  };

  test('a reviewer approves: approved, verified, ACTIVE, grant, case decided, ledger row', async () => {
    const { userId, appId, caseId } = await application({
      status: 'in_review',
      caseStatus: 'claimed',
    });
    const result = await withAdminTx(adminDb, (tx) =>
      approveBadgeApplication(tx, {
        applicationId: appId,
        decidedBy: { kind: 'admin', adminId },
        decisionNote: 'all checks pass',
        actionNote: 'checked against the badge rules',
      }),
    );
    expect(result).toEqual({
      ok: true,
      applicationId: appId,
      memberId: userId,
      previousStatus: 'in_review',
      caseId: caseId!,
      role: 'ACTIVE',
      autoDecided: false,
    });
    const state = await stateOf(userId, appId);
    expect(state.app).toEqual({
      status: 'approved',
      decided: true,
      reviewer: adminId,
      auto_decided: false,
      fix_step: null,
      decision_note: 'all checks pass',
      is_fraud: false,
      is_verified: true,
      has_verified_at: true,
      role: 'ACTIVE',
      case_status: 'decided',
      case_decision: 'approve_badge',
      case_decided: true,
      case_auto: false,
    });
    expect(state.grants).toEqual([
      { source: 'badge', source_id: appId, grants_verified: true, admin_id: adminId },
    ]);
    expect(state.actions).toEqual([
      {
        case_id: caseId,
        actor_kind: 'admin',
        admin_id: adminId,
        target_user_id: userId,
        target_type: 'badge_application',
        action: 'approve_badge',
        reason_code: 'approve_badge',
        note: 'checked against the badge rules',
      },
    ]);
    expect(state.roles).toEqual([
      { to_role: 'ACTIVE', reason: 'badge_approved', actor_kind: 'admin', admin_id: adminId },
    ]);

    // A second call is refused and writes nothing: no second grant or ledger row.
    const again = await withAdminTx(adminDb, (tx) =>
      approveBadgeApplication(tx, { applicationId: appId, decidedBy: { kind: 'admin', adminId } }),
    );
    expect(again).toEqual({ ok: false, reason: 'not_reviewable', status: 'approved' });
    const after = await stateOf(userId, appId);
    expect(after.grants).toHaveLength(1);
    expect(after.actions).toHaveLength(1);
    expect(after.roles).toHaveLength(1);
  });

  test('rule 13: with a live plan the approval lands on the plan’s role: Premium on CLASSIC, Gold on SUPER', async () => {
    for (const [plan, role] of [
      ['premium', 'CLASSIC'],
      ['gold', 'SUPER'],
    ] as const) {
      const { userId, appId } = await application({ status: 'in_review', caseStatus: 'claimed' });
      // A live paid plan bought while unverified: it counts once the member is verified. Written
      // as the owner (only billing writes grants; the fixture stands in for it).
      const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
        max: 1,
        onnotice: () => {},
      });
      try {
        await owner`
          INSERT INTO entitlement_grants (user_id, source, plan_code, starts_at, ends_at)
          VALUES (${userId}, 'subscription', ${plan}::plan_t, now() - interval '1 day',
                  now() + interval '29 days')`;
      } finally {
        await owner.end();
      }
      const result = await withAdminTx(adminDb, (tx) =>
        approveBadgeApplication(tx, {
          applicationId: appId,
          decidedBy: { kind: 'admin', adminId },
          decisionNote: 'all checks pass',
          actionNote: 'checked against the badge rules',
        }),
      );
      expect(result).toMatchObject({ ok: true, role });
      const [user] = await worker.sql<{ role: string; plan: string; is_verified: boolean }[]>`
        SELECT role::text AS role, plan::text AS plan, is_verified FROM users WHERE id = ${userId}`;
      expect(user).toEqual({ role, plan, is_verified: true });
    }
  });

  test('the system approves: auto-decided application and case, no reviewer', async () => {
    const { userId, appId, caseId } = await application();
    const result = await withWorkerTx(worker, (tx) =>
      approveBadgeApplication(tx, {
        applicationId: appId,
        decidedBy: { kind: 'system' },
        reasonCode: 'auto_rules',
      }),
    );
    expect(result).toEqual({
      ok: true,
      applicationId: appId,
      memberId: userId,
      previousStatus: 'submitted',
      caseId: caseId!,
      role: 'ACTIVE',
      autoDecided: true,
    });
    const state = await stateOf(userId, appId);
    expect(state.app).toEqual({
      status: 'approved',
      decided: true,
      reviewer: null,
      auto_decided: true,
      fix_step: null,
      decision_note: null,
      is_fraud: false,
      is_verified: true,
      has_verified_at: true,
      role: 'ACTIVE',
      case_status: 'decided',
      case_decision: 'approve_badge',
      case_decided: true,
      case_auto: true,
    });
    expect(state.grants).toEqual([
      { source: 'badge', source_id: appId, grants_verified: true, admin_id: null },
    ]);
    expect(state.actions).toEqual([
      {
        case_id: caseId,
        actor_kind: 'system',
        admin_id: null,
        target_user_id: userId,
        target_type: 'badge_application',
        action: 'approve_badge',
        reason_code: 'auto_rules',
        note: null,
      },
    ]);
    expect(state.roles).toEqual([
      { to_role: 'ACTIVE', reason: 'badge_approved', actor_kind: 'system', admin_id: null },
    ]);

    const again = await withWorkerTx(worker, (tx) =>
      approveBadgeApplication(tx, { applicationId: appId, decidedBy: { kind: 'system' } }),
    );
    expect(again).toEqual({ ok: false, reason: 'not_reviewable', status: 'approved' });
    expect((await stateOf(userId, appId)).grants).toHaveLength(1);
  });

  test('refusals write nothing: not reviewable, missing, no open case, a claim held by another', async () => {
    const system = { kind: 'system' } as const;
    const approve = (
      applicationId: string,
      decidedBy: Parameters<typeof approveBadgeApplication>[1]['decidedBy'] = system,
    ) => withWorkerTx(worker, (tx) => approveBadgeApplication(tx, { applicationId, decidedBy }));

    const draft = await application({ status: 'draft', caseStatus: null });
    expect(await approve(draft.appId)).toEqual({
      ok: false,
      reason: 'not_reviewable',
      status: 'draft',
    });
    const fixing = await application({ status: 'needs_fix' });
    expect(await approve(fixing.appId)).toEqual({
      ok: false,
      reason: 'not_reviewable',
      status: 'needs_fix',
    });
    expect(await approve(crypto.randomUUID())).toEqual({ ok: false, reason: 'not_found' });
    const lone = await application({ caseStatus: null });
    expect(await approve(lone.appId)).toEqual({ ok: false, reason: 'no_open_case' });
    const held = await application({ status: 'in_review', caseStatus: 'claimed' });
    expect(await approve(held.appId)).toEqual({
      ok: false,
      reason: 'case_not_held',
      claimedBy: adminId,
    });
    const queued = await application();
    expect(await approve(queued.appId, { kind: 'admin', adminId })).toEqual({
      ok: false,
      reason: 'case_not_held',
      claimedBy: null,
    });

    for (const { userId, appId } of [draft, fixing, lone, held, queued]) {
      const state = await stateOf(userId, appId);
      expect(state.app).toMatchObject({ decided: false, is_verified: false, role: 'BASIC' });
      expect(state.grants).toEqual([]);
      expect(state.actions).toEqual([]);
      expect(state.roles).toEqual([]);
    }
  });
});

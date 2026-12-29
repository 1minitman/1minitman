import { maskPhone } from '@1minitman/contracts';
import {
  approveBadgeApplication,
  badgeApprovedDedupeKey,
  enqueueNotification,
  type Database,
  type Tx,
} from '@1minitman/db';
import { badgeApplications } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { pgTable, smallint, timestamp, uuid } from 'drizzle-orm/pg-core';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination/keyset-list';
import { scopeAllows, withAuditedAdminTx, type AuditFn } from '../../admin-access';
import {
  caseQueueOrderOf,
  caseQueueSort,
  casesFor,
  claimCases,
  decideCases,
  openCasesFor,
  releaseCases,
  reviewCaseInScope,
  scopeCondition,
  type CaseRow,
} from '../../review-queue';
import type {
  BadgeActor,
  BadgeQueuePage,
  BadgeQueueQuery,
  BadgeReviewStore,
  BadgeReviewView,
  BadgeWriteEffects,
} from '../application/review-ports';
import { planBadgeDecision, type BadgeDecisionPlan } from '../domain/review-decision';

// A12 in PostgreSQL (MOD-06-API-07; plan §4.1 admin rows, §4.3 rules 13–19). A badge review is a
// `moderation_cases` row of kind `badge_review` whose source is the application
// (`source_table = 'badge_applications'`); `badge.autodecide` (MOD-06-WRK-01) opens it. Claims
// follow the shared review queue (TRX-206); every write is one admin transaction with its audit
// row and, for a decision, its `moderation_actions` row, its notification and its role refresh.

/** The case kind A12 reviews; also its queue key and `queue` scope value. */
export const BADGE_CASE_KIND = 'badge_review';
export const BADGE_PERMISSION = 'badges.review';
const SOURCE = 'badge_applications';
const KINDS = [BADGE_CASE_KIND] as const;
/** The application states a reviewer can claim and decide. */
const REVIEWABLE = ['submitted', 'in_review'];

/** The case columns the queue's keyset needs (no drizzle model of the table exists yet). */
const cases = pgTable('moderation_cases', {
  id: uuid('id').notNull(),
  priority: smallint('priority').notNull(),
  slaDueAt: timestamp('sla_due_at', { withTimezone: true }).notNull(),
});
const submittedAt = {
  column: badgeApplications.submittedAt,
  kind: 'timestamp',
  direction: 'asc',
} as const;
/**
 * The queue's default `sla_due_at` is the shared queue order (`CASE_QUEUE_ORDER`: priority, then
 * SLA; P-1211, GAP-MOD04-26), so a raised case comes first, as claim-next takes it; the
 * application id breaks ties (one open `badge_review` case per application). It was SLA and id
 * alone before: a cursor from then is refused with a 422. The QA tab lists decided cases, which no
 * one claims, so it keeps the SLA order.
 */
const queueList = defineKeysetList({
  list: 'admin.badge_queue',
  sorts: { sla_due_at: caseQueueSort(cases), submitted_at: submittedAt },
  id: badgeApplications.id,
});
const qaList = defineKeysetList({
  list: 'admin.badge_qa',
  sorts: {
    sla_due_at: { column: cases.slaDueAt, kind: 'timestamp', direction: 'asc' },
    submitted_at: submittedAt,
  },
  id: badgeApplications.id,
});

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

type AppRow = {
  id: string;
  user_id: string;
  status: string;
  steps_done: string[];
  current_step: string;
  trigger_surface: string | null;
  fix_step: string | null;
  submitted_at: string | null;
  sla_due_at: string | null;
  auto_decided: boolean;
  risk_score: string | null;
  payment_transaction_id: string | null;
  decision_reason_code: string | null;
  member_message_key: string | null;
  decision_note: string | null;
  is_fraud: boolean;
  reviewer_admin_id: string | null;
  decided_at: string | null;
  refund_id: string | null;
  country: string | null;
  nickname: string | null;
  age: number | null;
};

const appRow = async (tx: Tx, applicationId: string, lock: boolean) => {
  const [row] = await tx.execute<AppRow>(sql`
    SELECT a.id, a.user_id, a.status::text AS status, a.steps_done::text[] AS steps_done,
           a.current_step::text AS current_step, a.trigger_surface, a.fix_step::text AS fix_step,
           ${iso(sql`a.submitted_at`)} AS submitted_at, ${iso(sql`a.sla_due_at`)} AS sla_due_at,
           a.auto_decided, a.risk_score::text AS risk_score, a.payment_transaction_id,
           a.decision_reason_code, a.member_message_key, a.decision_note, a.is_fraud,
           a.reviewer_admin_id, ${iso(sql`a.decided_at`)} AS decided_at, a.refund_id,
           u.country::text AS country, p.nickname,
           date_part('year', age(p.birth_date))::int AS age
      FROM badge_applications a
      LEFT JOIN users u ON u.id = a.user_id
      LEFT JOIN profiles p ON p.user_id = a.user_id
     WHERE a.id = ${applicationId}::uuid
     ${lock ? sql`FOR UPDATE OF a` : sql``}`);
  return row;
};

/** An application is visible when one scope covers it: its case's country or queue, or own. */
const inScope = (actor: BadgeActor, app: Pick<AppRow, 'country'>, caseRows: readonly CaseRow[]) =>
  (caseRows.length > 0 ? caseRows : [null]).some((c) =>
    reviewCaseInScope(
      actor.scopes,
      {
        country: c?.country ?? app.country,
        queue: c?.kind ?? null,
        claimedBy: c?.claimed_by ?? null,
      },
      actor.adminId,
    ),
  );

/** The application, with its cases, or 404 when it is missing or outside the actor's scope. */
const loadVisible = async (tx: Tx, actor: BadgeActor, applicationId: string, lock: boolean) => {
  const app = await appRow(tx, applicationId, lock);
  if (!app) throw new ProblemError('not_found');
  const open = lock
    ? await openCasesFor(tx, { table: SOURCE, id: applicationId, kinds: KINDS })
    : [];
  const all =
    open.length > 0 ? open : await casesFor(tx, { table: SOURCE, id: applicationId, kinds: KINDS });
  if (!inScope(actor, app, all)) throw new ProblemError('not_found');
  return { app, open };
};

/** "Already claimed by <name>" ([ADM A12]): the holder's display name, staff data. */
const alreadyClaimed = async (tx: Tx, holder: string | null): Promise<never> => {
  const [admin] = holder
    ? await tx.execute<{ display_name: string }>(sql`
        SELECT display_name FROM admin_users WHERE id = ${holder}::uuid`)
    : [];
  throw new ProblemError('already_claimed', {
    detail: admin
      ? `Already claimed by ${admin.display_name}`
      : 'Already claimed by another reviewer',
  });
};

/** Takes the open case for the actor; 409 when another reviewer holds it, or none is open. */
const takeCases = async (
  tx: Tx,
  actor: BadgeActor,
  app: AppRow,
  open: readonly CaseRow[],
  timeoutMinutes: number,
): Promise<CaseRow[]> => {
  if (open.length === 0 || !REVIEWABLE.includes(app.status)) {
    throw new ProblemError('illegal_state', {
      detail: 'This application is not waiting for a review.',
    });
  }
  // One guarded UPDATE decides, under the row locks `openCasesFor` holds (rule 17).
  const taken = await claimCases(
    tx,
    open.map((c) => c.id),
    actor.adminId,
    timeoutMinutes,
  );
  if (taken.length !== open.length) {
    const held = open.find((c) => !taken.some((t) => t.id === c.id));
    return alreadyClaimed(tx, held?.claimed_by ?? null);
  }
  return taken;
};

const effectsOf = (app: AppRow, caseRows: readonly CaseRow[]): BadgeWriteEffects => ({
  caseIds: caseRows.map((c) => c.id),
  country: caseRows[0]?.country ?? app.country,
});

/** The review screen (GAP-MOD06-07): masked, and never a video, vendor session or template. */
const readReview = async (tx: Tx, applicationId: string): Promise<BadgeReviewView> => {
  const app = await appRow(tx, applicationId, false);
  if (!app) throw new ProblemError('not_found');
  const [kase] = await tx.execute<{
    id: string;
    status: 'queued' | 'claimed' | 'awaiting_member' | 'decided' | 'closed';
    sla_due_at: string;
    claimed_by: string | null;
    claimed_at: string | null;
    decided_at: string | null;
    decision: string | null;
    auto_decided: boolean;
    sampled_for_qa: boolean;
    qa_verdict: 'agree' | 'disagree' | null;
    pending_approval_id: string | null;
  }>(sql`
    SELECT id, status::text AS status, ${iso(sql`sla_due_at`)} AS sla_due_at, claimed_by,
           ${iso(sql`claimed_at`)} AS claimed_at, ${iso(sql`decided_at`)} AS decided_at,
           decision::text AS decision, auto_decided, sampled_for_qa, qa_verdict,
           pending_approval_id
      FROM moderation_cases
     WHERE source_table = ${SOURCE} AND source_id = ${applicationId}::uuid
       AND kind = ${BADGE_CASE_KIND}::case_kind_t
     ORDER BY created_at DESC, id DESC
     LIMIT 1`);
  const checks = await tx.execute<{
    kind: BadgeReviewView['checks'][number]['kind'];
    result: BadgeReviewView['checks'][number]['result'];
    score: string | null;
    reason_codes: string[];
    created_at: string;
  }>(sql`
    SELECT kind::text AS kind, result::text AS result, score::text AS score, reason_codes,
           ${iso(sql`created_at`)} AS created_at
      FROM verification_records
     WHERE badge_application_id = ${applicationId}::uuid
     ORDER BY created_at, id`);
  // Rule 19: attempts and outcomes only; `vendor_session_id` is never selected.
  const liveness = await tx.execute<BadgeReviewView['liveness'][number]>(sql`
    SELECT attempt_no, status::text AS status, sent_to_manual_review,
           video_deleted_at IS NOT NULL AS video_deleted, ${iso(sql`created_at`)} AS created_at,
           ${iso(sql`completed_at`)} AS completed_at
      FROM liveness_sessions
     WHERE badge_application_id = ${applicationId}::uuid
     ORDER BY attempt_no, created_at`);
  const [phone] = await tx.execute<{
    e164: string;
    country: string;
    number_type: string;
    verified_at: string | null;
    dial_code: string | null;
  }>(sql`
    SELECT n.e164::text AS e164, n.country::text AS country, n.number_type::text AS number_type,
           ${iso(sql`n.verified_at`)} AS verified_at, c.dial_code
      FROM phone_numbers n LEFT JOIN countries c ON c.iso2 = n.country
     WHERE n.user_id = ${app.user_id}::uuid AND n.released_at IS NULL
     LIMIT 1`);
  const [consent] = await tx.execute<{ version: string; granted_at: string }>(sql`
    SELECT version, ${iso(sql`created_at`)} AS granted_at
      FROM consent_records
     WHERE user_id = ${app.user_id}::uuid AND kind = 'biometric' AND action = 'granted'
     ORDER BY created_at DESC, id DESC
     LIMIT 1`);
  const [payment] = app.payment_transaction_id
    ? await tx.execute<{ status: string; provider: string }>(sql`
        SELECT status::text AS status, provider::text AS provider
          FROM transactions WHERE id = ${app.payment_transaction_id}::uuid`)
    : [];
  const [pending] = await tx.execute<NonNullable<BadgeReviewView['pending_action']>>(sql`
    SELECT kind, gate, target_user_id, ${iso(sql`created_at`)} AS created_at,
           ${iso(sql`expires_at`)} AS expires_at
      FROM pending_actions
     WHERE user_id = ${app.user_id}::uuid AND gate = 'black_badge' AND completed_at IS NULL
       AND expires_at > now()
     ORDER BY created_at DESC, id DESC
     LIMIT 1`);
  return {
    application: {
      id: app.id,
      status: app.status as BadgeReviewView['application']['status'],
      steps_done: app.steps_done as BadgeReviewView['application']['steps_done'],
      current_step: app.current_step as BadgeReviewView['application']['current_step'],
      trigger_surface: app.trigger_surface as BadgeReviewView['application']['trigger_surface'],
      fix_step: app.fix_step as BadgeReviewView['application']['fix_step'],
      submitted_at: app.submitted_at,
      sla_due_at: app.sla_due_at,
    },
    member_id: app.user_id,
    auto_decided: app.auto_decided,
    risk_score: app.risk_score,
    claimed_by: kase?.status === 'claimed' ? kase.claimed_by : null,
    checks: [...checks],
    case: kase ?? null,
    member: {
      nickname: app.nickname,
      age: app.age,
      country: app.country,
      phone: phone
        ? {
            masked: maskPhone(phone.e164, phone.dial_code),
            country: phone.country,
            number_type: phone.number_type,
            verified_at: phone.verified_at,
          }
        : null,
    },
    decision: {
      fix_step: app.fix_step as BadgeReviewView['decision']['fix_step'],
      reason_code: app.decision_reason_code,
      member_message_key: app.member_message_key,
      note: app.decision_note,
      is_fraud: app.is_fraud,
      reviewer_admin_id: app.reviewer_admin_id,
      decided_at: app.decided_at,
      refund_id: app.refund_id,
    },
    payment: app.payment_transaction_id
      ? {
          transaction_id: app.payment_transaction_id,
          status: payment?.status ?? null,
          provider: payment?.provider ?? null,
        }
      : null,
    liveness: [...liveness],
    consent: consent ?? null,
    pending_action: pending ?? null,
  };
};

/** The reason code and the member's message come from `decision_reasons` (rules 14, 15). */
const checkReasons = async (tx: Tx, plan: BadgeDecisionPlan) => {
  if (!plan.reasonDomain) return;
  const [found] = await tx.execute<{ code: boolean; message: boolean }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM decision_reasons
               WHERE domain = ${plan.reasonDomain} AND code = ${plan.reasonCode} AND is_active)
        AS code,
      EXISTS (SELECT 1 FROM decision_reasons
               WHERE domain = ${plan.reasonDomain} AND member_message_key = ${plan.memberMessageKey}
                 AND is_active) AS message`);
  const errors = [
    ...(found?.code
      ? []
      : [{ path: 'reason_code', code: 'not_allowed' as const, message: 'Unknown reason' }]),
    ...(found?.message
      ? []
      : [
          {
            path: 'member_message_key',
            code: 'not_allowed' as const,
            message: 'Unknown member message',
          },
        ]),
  ];
  if (errors.length > 0) throw new ProblemError('validation', { errors });
};

/** Rule 18: no decision while a vendor result is pending or the payment is missing. */
const checkReady = async (tx: Tx, app: AppRow) => {
  const [pending] = await tx.execute<{ pending: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM liveness_sessions
                    WHERE badge_application_id = ${app.id}::uuid AND status = 'pending')
        OR EXISTS (SELECT 1 FROM verification_records
                    WHERE badge_application_id = ${app.id}::uuid AND result = 'pending')
        AS pending`);
  if (pending?.pending) throw new ProblemError('vendor_result_pending');
  // A re-verification carries the member's original paid transaction (TRX-003): the same check.
  const [paid] = app.payment_transaction_id
    ? await tx.execute<{ ok: boolean }>(sql`
        SELECT true AS ok FROM transactions t JOIN products p ON p.id = t.product_id
         WHERE t.id = ${app.payment_transaction_id}::uuid AND t.user_id = ${app.user_id}::uuid
           AND t.status = 'succeeded' AND p.code = 'black_badge'`)
    : [];
  if (!paid) throw new ProblemError('payment_required');
};

/**
 * Rule 13 through the approval shared with `badge.autodecide` (`@1minitman/db`, P-0427): the
 * application, the grant, the verified flag, the role, the case and the ledger row. Answers the
 * case it decided.
 */
const approve = async (
  tx: Tx,
  actor: BadgeActor,
  app: AppRow,
  taken: readonly CaseRow[],
  plan: BadgeDecisionPlan,
  reason: string,
): Promise<CaseRow[]> => {
  const approved = await approveBadgeApplication(tx, {
    applicationId: app.id,
    decidedBy: { kind: 'admin', adminId: actor.adminId },
    decisionNote: plan.note,
    actionNote: reason,
  });
  // The store has locked, checked and claimed both rows, so a refusal means they changed under it.
  if (!approved.ok) {
    throw new ProblemError('illegal_state', {
      detail: 'This application is not waiting for a decision.',
    });
  }
  return taken.filter((c) => c.id === approved.caseId);
};

/** Needs fix or not approved (rules 14, 15): the application, the role, the case, the ledger. */
const refuse = async (
  tx: Tx,
  actor: BadgeActor,
  app: AppRow,
  taken: readonly CaseRow[],
  plan: BadgeDecisionPlan,
  reason: string,
): Promise<{ closed: CaseRow[]; reverificationId: string | null }> => {
  await tx.execute(sql`
    UPDATE badge_applications
       SET status = ${plan.status}::badge_status_t,
           decided_at = now(),
           reviewer_admin_id = ${actor.adminId}::uuid,
           fix_step = ${plan.fixStep}::badge_step_t,
           decision_reason_code = ${plan.reasonCode},
           member_message_key = ${plan.memberMessageKey},
           decision_note = ${plan.note},
           is_fraud = ${plan.isFraud}
           ${
             plan.fixStep
               ? // Rule 14: the member redoes only that step; the reminder starts again.
                 sql`, steps_done = array_remove(steps_done, ${plan.fixStep}::badge_step_t),
                      current_step = ${plan.fixStep}::badge_step_t, reminder_sent_at = NULL`
               : sql``
           }
     WHERE id = ${app.id}::uuid`);
  // MOD-06 rule 23 (P-0967; coordinator, 24 Dec 2026): a forced re-verification that is not
  // approved withdraws verification exactly as PM4 rule 21 does: the badge grant and verified
  // drop, the role recomputes below, billing is untouched (no refund: badge.refund never refunds
  // a re-verification). The request completes and its case closes.
  const [reverification] =
    plan.status === 'not_approved'
      ? await tx.execute<{ id: string; case_id: string | null }>(sql`
          SELECT id::text AS id, case_id::text AS case_id FROM reverification_requests
           WHERE badge_application_id = ${app.id}::uuid AND status = 'open' FOR UPDATE`)
      : [];
  if (reverification) {
    // PM4's withdrawal with this decision's own labels (migration 0270): the badge grant
    // revoked, a paid role down to BASIC, verified cleared, the role recomputed.
    await tx.execute(sql`
      SELECT withdraw_verification(${app.user_id}::uuid, 'reverification_not_approved', 'admin',
                                   ${actor.adminId}::uuid)`);
  }
  // Not approved: back to BASIC (rule 15); the role from compute_member_role().
  await tx.execute(sql`
    SELECT refresh_member_role(${app.user_id}::uuid, ${`badge_${plan.status}`}, 'admin',
                               ${actor.adminId}::uuid)`);
  const closed = await decideCases(
    tx,
    taken.map((c) => c.id),
    plan.action,
  );
  await tx.execute(sql`
    INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                    target_id, action, reason_code, note)
    VALUES (${taken[0]?.id ?? null}::uuid, 'admin', ${actor.adminId}::uuid, ${app.user_id}::uuid,
            'badge_application', ${app.id}::uuid, ${plan.action}::moderation_action_t,
            ${plan.reasonCode ?? plan.action}, ${reason})`);
  if (reverification) {
    await tx.execute(sql`
      UPDATE reverification_requests SET status = 'completed', completed_at = now()
       WHERE id = ${reverification.id}::uuid`);
    if (reverification.case_id) {
      await tx.execute(sql`
        UPDATE moderation_cases SET status = 'closed' WHERE id = ${reverification.case_id}::uuid`);
    }
  }
  return { closed, reverificationId: reverification?.id ?? null };
};

/** Applies a decision plan to the application, the member and the case (rules 13–16). */
const applyDecision = async (
  tx: Tx,
  actor: BadgeActor,
  app: AppRow,
  taken: readonly CaseRow[],
  plan: BadgeDecisionPlan,
  reason: string,
  audit: AuditFn,
) => {
  const refused =
    plan.decision === 'approve' ? null : await refuse(tx, actor, app, taken, plan, reason);
  const closed = refused ? refused.closed : await approve(tx, actor, app, taken, plan, reason);
  // A failed forced re-verification is recorded on the decision's own audit row (P-0967).
  const reverification = refused?.reverificationId
    ? { reverification_request_id: refused.reverificationId, reverification: 'withdrawn' }
    : {};
  // MOD-11's outbox, in this transaction (plan §4.2); one literal call per template, so the
  // enqueuer check (TRX-176) reads each. The 24 h needs-fix reminder is `badge.reminders`
  // (MOD-06-WRK-02) on `badge.needs_fix_reminder_hours` from `decided_at`.
  const recipient = { kind: 'member' as const, userId: app.user_id };
  if (plan.template === 'N12') {
    await enqueueNotification(tx, {
      templateCode: 'N12',
      recipient,
      params: {},
      dedupeKey: badgeApprovedDedupeKey(app.id),
    });
  } else if (plan.template === 'N13') {
    await enqueueNotification(tx, {
      templateCode: 'N13',
      recipient,
      params: { fix_step: plan.fixStep, member_message_key: plan.memberMessageKey },
    });
  } else if (plan.template === 'N29') {
    await enqueueNotification(tx, {
      templateCode: 'N29',
      recipient,
      params: { member_message_key: plan.memberMessageKey },
      dedupeKey: `badge:${app.id}:not_approved`,
    });
  }
  await audit({
    action: plan.audit,
    targetType: 'badge_application',
    targetId: app.id,
    before: { status: app.status, fix_step: app.fix_step, is_fraud: app.is_fraud },
    after: {
      status: plan.status,
      fix_step: plan.fixStep,
      reason_code: plan.reasonCode,
      member_message_key: plan.memberMessageKey,
      is_fraud: plan.isFraud,
      case_ids: closed.map((c) => c.id),
      ...reverification,
    },
    plain: [
      'status',
      'fix_step',
      'reason_code',
      'member_message_key',
      'is_fraud',
      'case_ids',
      ...Object.keys(reverification),
    ],
  });
  return { closed, withdrew: Boolean(refused?.reverificationId) };
};

/** A claim's own writes: the application moves to `in_review`, and `badge.claim` is audited. */
const claimed = async (tx: Tx, app: AppRow, taken: readonly CaseRow[], audit: AuditFn) => {
  if (app.status === 'submitted') {
    await tx.execute(sql`
      UPDATE badge_applications SET status = 'in_review' WHERE id = ${app.id}::uuid`);
  }
  await audit({
    action: 'badge.claim',
    targetType: 'badge_application',
    targetId: app.id,
    after: { case_ids: taken.map((c) => c.id) },
    plain: ['case_ids'],
  });
};

/** The queue's and the QA list's item. */
type ItemRow = {
  id: string;
  user_id: string;
  status: string;
  country: string | null;
  submitted_at: string;
  sla_due_at: string | null;
  claimed_by: string | null;
  auto_decided: boolean;
  case_id: string;
  cursor_key: string;
};
const toItem = (row: ItemRow): BadgeQueuePage['items'][number] => ({
  id: row.id,
  member_id: row.user_id,
  status: row.status as BadgeQueuePage['items'][number]['status'],
  country: row.country,
  submitted_at: row.submitted_at,
  sla_due_at: row.sla_due_at,
  claimed_by: row.claimed_by,
  auto_decided: row.auto_decided,
  case_id: row.case_id,
});

const CASE_COUNTRY = sql`COALESCE(moderation_cases.country, u.country)`;
const scopeOf = (actor: BadgeActor) =>
  scopeCondition(actor.scopes, actor.adminId, {
    country: CASE_COUNTRY,
    queue: sql`moderation_cases.kind::text`,
    claimedBy: sql`moderation_cases.claimed_by`,
  });
/** A claim held by nobody, or idle past the timeout (the release job's rule). */
const unclaimed = (timeoutMinutes: number) => sql`(moderation_cases.status = 'queued'
  OR (moderation_cases.status = 'claimed'
      AND (moderation_cases.claimed_by IS NULL
           OR moderation_cases.claimed_at < now() - make_interval(mins => ${timeoutMinutes}))))`;

const ITEM_COLUMNS = sql`badge_applications.id, badge_applications.user_id,
  badge_applications.status::text AS status, ${CASE_COUNTRY}::text AS country,
  ${iso(sql`badge_applications.submitted_at`)} AS submitted_at,
  ${iso(sql`moderation_cases.sla_due_at`)} AS sla_due_at,
  CASE WHEN moderation_cases.status = 'claimed' THEN moderation_cases.claimed_by END AS claimed_by,
  badge_applications.auto_decided, moderation_cases.id AS case_id`;

export const postgresBadgeReviewStore = (database: Database): BadgeReviewStore => ({
  async queue(actor, query: BadgeQueueQuery, timeoutMinutes) {
    const page = queueList.plan(query);
    const rows = await database.db.execute<ItemRow>(sql`
      SELECT ${ITEM_COLUMNS}, ${page.key} AS cursor_key
        FROM moderation_cases
        JOIN badge_applications ON badge_applications.id = moderation_cases.source_id
        LEFT JOIN users u ON u.id = badge_applications.user_id
       WHERE moderation_cases.source_table = ${SOURCE}
         AND moderation_cases.kind = ${BADGE_CASE_KIND}::case_kind_t
         AND moderation_cases.status IN ('queued', 'claimed')
         AND badge_applications.status::text = ANY(${`{${REVIEWABLE.join(',')}}`}::text[])
         AND ${scopeOf(actor)}
         ${query.status ? sql`AND badge_applications.status = ${query.status}::badge_status_t` : sql``}
         ${query.country ? sql`AND ${CASE_COUNTRY} = ${query.country}` : sql``}
         ${
           query.overdue === undefined
             ? sql``
             : query.overdue === 'true'
               ? sql`AND moderation_cases.sla_due_at < now()`
               : sql`AND moderation_cases.sla_due_at >= now()`
         }
         ${
           query.claimed === undefined
             ? sql``
             : query.claimed === 'true'
               ? sql`AND NOT ${unclaimed(timeoutMinutes)}`
               : sql`AND ${unclaimed(timeoutMinutes)}`
         }
         ${page.where ? sql`AND ${page.where}` : sql``}
       ORDER BY ${sql.join(page.orderBy, sql`, `)}
       LIMIT ${page.fetch}`);
    return page.toResponse([...rows], toItem);
  },

  async qa(actor, query) {
    // Auto-decided cases sampled for QA that wait for a verdict ([ADM A12] QA tab). The queue's
    // `status`, `overdue` and `claimed` filters describe open cases, so only `country` applies.
    const page = qaList.plan(query);
    const rows = await database.db.execute<ItemRow>(sql`
      SELECT ${ITEM_COLUMNS}, ${page.key} AS cursor_key
        FROM moderation_cases
        JOIN badge_applications ON badge_applications.id = moderation_cases.source_id
        LEFT JOIN users u ON u.id = badge_applications.user_id
       WHERE moderation_cases.source_table = ${SOURCE}
         AND moderation_cases.kind = ${BADGE_CASE_KIND}::case_kind_t
         AND moderation_cases.auto_decided AND moderation_cases.sampled_for_qa
         AND moderation_cases.qa_verdict IS NULL
         AND badge_applications.submitted_at IS NOT NULL
         AND ${scopeOf(actor)}
         ${query.country ? sql`AND ${CASE_COUNTRY} = ${query.country}` : sql``}
         ${page.where ? sql`AND ${page.where}` : sql``}
       ORDER BY ${sql.join(page.orderBy, sql`, `)}
       LIMIT ${page.fetch}`);
    return page.toResponse([...rows], toItem);
  },

  detail(actor, applicationId) {
    // Every view of a member's verification detail is audited ([ADM §1.3], plan §4.1).
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      await loadVisible(tx, actor, applicationId, false);
      const review = await readReview(tx, applicationId);
      await audit({
        action: 'badge.view',
        targetType: 'badge_application',
        targetId: applicationId,
      });
      return review;
    });
  },

  claim(actor, applicationId, timeoutMinutes) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const { app, open } = await loadVisible(tx, actor, applicationId, true);
      const taken = await takeCases(tx, actor, app, open, timeoutMinutes);
      await claimed(tx, app, taken, audit);
      return { review: await readReview(tx, applicationId), effects: effectsOf(app, taken) };
    });
  },

  claimNext(actor, timeoutMinutes) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      // The first unclaimed case in scope in the shared queue order (P-1211); one another
      // reviewer takes first is passed over.
      const passed: string[] = [];
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const [next] = await tx.execute<{ id: string }>(sql`
          SELECT badge_applications.id
            FROM moderation_cases
            JOIN badge_applications ON badge_applications.id = moderation_cases.source_id
            LEFT JOIN users u ON u.id = badge_applications.user_id
           WHERE moderation_cases.source_table = ${SOURCE}
             AND moderation_cases.kind = ${BADGE_CASE_KIND}::case_kind_t
             AND ${unclaimed(timeoutMinutes)}
             AND badge_applications.status::text = ANY(${`{${REVIEWABLE.join(',')}}`}::text[])
             AND ${scopeOf(actor)}
             ${
               passed.length > 0
                 ? sql`AND badge_applications.id <> ALL(${`{${passed.join(',')}}`}::uuid[])`
                 : sql``
             }
           ORDER BY ${caseQueueOrderOf('moderation_cases')}
           LIMIT 1`);
        if (!next) break;
        const { app, open } = await loadVisible(tx, actor, next.id, true);
        const taken =
          REVIEWABLE.includes(app.status) && open.length > 0
            ? await claimCases(
                tx,
                open.map((c) => c.id),
                actor.adminId,
                timeoutMinutes,
              )
            : [];
        if (taken.length === 0 || taken.length !== open.length) {
          passed.push(next.id);
          continue;
        }
        await claimed(tx, app, taken, audit);
        return { review: await readReview(tx, app.id), effects: effectsOf(app, taken) };
      }
      throw new ProblemError('not_found', {
        detail: 'No application waits for a review in your scope.',
      });
    });
  },

  release(actor, applicationId) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const { app, open } = await loadVisible(tx, actor, applicationId, true);
      const mine = open.filter((c) => c.status === 'claimed' && c.claimed_by === actor.adminId);
      if (mine.length === 0) {
        const held = open.find((c) => c.status === 'claimed');
        if (held) return alreadyClaimed(tx, held.claimed_by);
        throw new ProblemError('illegal_state', {
          detail: 'You do not hold a claim on this application.',
        });
      }
      const released = await releaseCases(
        tx,
        mine.map((c) => c.id),
        actor.adminId,
      );
      await audit({
        action: 'badge.release',
        targetType: 'badge_application',
        targetId: applicationId,
        after: { case_ids: released.map((c) => c.id) },
        plain: ['case_ids'],
      });
      return { review: await readReview(tx, applicationId), effects: effectsOf(app, released) };
    });
  },

  decide(actor, applicationId, input, timeoutMinutes) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const plan = planBadgeDecision(input);
      if ('errors' in plan) throw new ProblemError('validation', { errors: plan.errors });
      const { app, open } = await loadVisible(tx, actor, applicationId, true);
      if (!REVIEWABLE.includes(app.status)) {
        throw new ProblemError('illegal_state', {
          detail: 'This application is not waiting for a decision.',
        });
      }
      await checkReasons(tx, plan);
      await checkReady(tx, app);
      const taken = await takeCases(tx, actor, app, open, timeoutMinutes);
      // Rule 15: no refund here. Refunds are the worker's `badge.refund` (P-0419): it reads the
      // refused applications and sets `refund_id`, so a decision leaves it null.
      const { closed, withdrew } = await applyDecision(
        tx,
        actor,
        app,
        taken,
        plan,
        input.reason,
        audit,
      );
      return {
        review: await readReview(tx, applicationId),
        effects: effectsOf(app, closed),
        ban: plan.alsoBan
          ? { memberId: app.user_id, caseId: closed[0]?.id ?? null, country: app.country }
          : null,
        approvedMemberId: plan.status === 'approved' ? app.user_id : null,
        withdrawnMemberId: withdrew ? app.user_id : null,
      };
    });
  },

  async recordBanApproval(actor, caseId, approvalId) {
    // The approval request wrote its own audit row (`member.ban.request`); linking it to the case
    // is a write of its own, so it is audited too (MOD-01 rule 37).
    await withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      await tx.execute(sql`
        UPDATE moderation_cases SET pending_approval_id = ${approvalId}::uuid
         WHERE id = ${caseId}::uuid`);
      await audit({
        action: 'badge.ban.link',
        targetType: 'moderation_case',
        targetId: caseId,
        after: { pending_approval_id: approvalId },
        plain: ['pending_approval_id'],
      });
    });
  },

  verdict(actor, caseId, input) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const [kase] = await tx.execute<{
        id: string;
        country: string | null;
        auto_decided: boolean;
        sampled_for_qa: boolean;
        qa_verdict: string | null;
        claimed_by: string | null;
      }>(sql`
        SELECT c.id, COALESCE(c.country, u.country)::text AS country, c.auto_decided,
               c.sampled_for_qa, c.qa_verdict, c.claimed_by
          FROM moderation_cases c LEFT JOIN users u ON u.id = c.subject_user_id
         WHERE c.id = ${caseId}::uuid AND c.kind = ${BADGE_CASE_KIND}::case_kind_t
         FOR UPDATE OF c`);
      if (
        !kase ||
        !scopeAllows(
          actor.scopes,
          { country: kase.country, queue: BADGE_CASE_KIND, ownerAdminId: kase.claimed_by },
          actor.adminId,
        )
      ) {
        throw new ProblemError('not_found');
      }
      if (!kase.auto_decided || !kase.sampled_for_qa) {
        throw new ProblemError('illegal_state', { detail: 'This case is not sampled for QA.' });
      }
      if (kase.qa_verdict !== null) {
        throw new ProblemError('illegal_state', { detail: 'A QA verdict is already recorded.' });
      }
      // `ck_cases_qa`: a disagreement carries its reason.
      if (input.verdict === 'disagree' && !input.reason) {
        throw new ProblemError('validation', {
          errors: [{ path: 'reason', code: 'required', message: 'Say why you disagree' }],
        });
      }
      const [row] = await tx.execute<{ recorded_at: string }>(sql`
        UPDATE moderation_cases
           SET qa_verdict = ${input.verdict}, qa_by = ${actor.adminId}::uuid, qa_at = now(),
               qa_reason = ${input.reason ?? null}
         WHERE id = ${caseId}::uuid
        RETURNING ${iso(sql`qa_at`)} AS recorded_at`);
      await audit({
        action: `badge.qa.${input.verdict}`,
        targetType: 'moderation_case',
        targetId: caseId,
        before: { qa_verdict: null },
        after: { qa_verdict: input.verdict },
        plain: ['qa_verdict'],
      });
      return { case_id: caseId, verdict: input.verdict, recorded_at: row!.recorded_at };
    });
  },
});

/** A04's count of this queue (P-0893): open and overdue, as its list counts them, in scope. */
export const badgeQueueCounts = async (
  database: Database,
  actor: Pick<BadgeActor, 'adminId' | 'scopes'>,
): Promise<{ open: number; overdue: number }> => {
  const [row] = await database.db.execute<{ open: number; overdue: number }>(sql`
    SELECT count(*)::int AS open,
           (count(*) FILTER (WHERE moderation_cases.sla_due_at < now()))::int AS overdue
      FROM moderation_cases
      JOIN badge_applications ON badge_applications.id = moderation_cases.source_id
      LEFT JOIN users u ON u.id = badge_applications.user_id
     WHERE moderation_cases.source_table = ${SOURCE}
       AND moderation_cases.kind = ${BADGE_CASE_KIND}::case_kind_t
       AND moderation_cases.status IN ('queued', 'claimed')
       AND badge_applications.status::text = ANY(${`{${REVIEWABLE.join(',')}}`}::text[])
       AND ${scopeOf(actor as BadgeActor)}`);
  return { open: row?.open ?? 0, overdue: row?.overdue ?? 0 };
};

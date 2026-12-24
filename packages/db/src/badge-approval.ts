import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// The Black Badge approval shared by the admin decide route (MOD-06-API-07, A12) and the worker's
// `badge.autodecide` (MOD-06-WRK-01) (P-0427; MOD-06 plan §4.3 rule 13): one copy, so a reviewer's
// approval and an automatic one leave the application, the member, the case and the ledger the
// same. It runs inside the caller's transaction. The caller keeps its own checks before it (rule
// 18: no vendor result pending, a paid transaction; the admin's scope and claim), its audit row
// and the N12 notice after it (MOD-11's outbox, `badgeApprovedDedupeKey`). The pending-action
// replay of rule 13 is MOD-06-API-08's and is not done here.

/** The case kind of a badge review, and its source table. */
export const BADGE_REVIEW_CASE_KIND = 'badge_review';
const SOURCE = 'badge_applications';

/** The application states an approval may follow. */
export const BADGE_REVIEWABLE_STATUSES: readonly string[] = ['submitted', 'in_review'];

/** Who approves: a reviewer, or the system (`badge.autodecide`, auto-decided). */
export type BadgeDecider = { kind: 'admin'; adminId: string } | { kind: 'system' };

export interface BadgeApprovalInput {
  applicationId: string;
  decidedBy: BadgeDecider;
  /** `badge_applications.decision_note`: the reviewer's optional note. */
  decisionNote?: string | null;
  /** `moderation_actions.reason_code`; default `approve_badge`. */
  reasonCode?: string;
  /** `moderation_actions.note`: the reviewer's typed reason, or the rule that approved. */
  actionNote?: string | null;
}

/** Why the approval was not applied; nothing was written. */
export type BadgeApprovalRefusal =
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_reviewable'; status: string }
  | { ok: false; reason: 'no_open_case' }
  | { ok: false; reason: 'case_not_held'; claimedBy: string | null };

export interface BadgeApproved {
  ok: true;
  applicationId: string;
  memberId: string;
  /** The application's status before the approval (`submitted` or `in_review`). */
  previousStatus: string;
  /** The `badge_review` case decided `approve_badge`. */
  caseId: string;
  /** `users.role` after `refresh_member_role()`. */
  role: string;
  autoDecided: boolean;
}

export type BadgeApprovalResult = BadgeApproved | BadgeApprovalRefusal;

/** The N12 dedupe key both callers pass, so one application never sends two approvals. */
export const badgeApprovedDedupeKey = (applicationId: string): string =>
  `badge:${applicationId}:approved`;

type CaseState = { id: string; status: string; claimed_by: string | null };

/**
 * The refusal for the application's status and its case, or null when the approval may go on.
 * The application must wait for a decision and have an open `badge_review` case. A reviewer
 * must hold the case's claim; the system decides only a queued case, never one a reviewer holds.
 */
export const approvalRefusal = (
  status: string | null,
  kase: CaseState | null,
  decidedBy: BadgeDecider,
): BadgeApprovalRefusal | null => {
  if (status === null) return { ok: false, reason: 'not_found' };
  if (!BADGE_REVIEWABLE_STATUSES.includes(status)) {
    return { ok: false, reason: 'not_reviewable', status };
  }
  if (!kase || (kase.status !== 'queued' && kase.status !== 'claimed')) {
    return { ok: false, reason: 'no_open_case' };
  }
  const held =
    decidedBy.kind === 'admin'
      ? kase.status === 'claimed' && kase.claimed_by === decidedBy.adminId
      : kase.status === 'queued';
  return held ? null : { ok: false, reason: 'case_not_held', claimedBy: kase.claimed_by };
};

/**
 * Approves a Black Badge application (rule 13): the application `approved` with `decided_at` and
 * its reviewer (none when automatic, then `auto_decided`); the badge grant; `users.is_verified`
 * and `verified_at`; the role from `compute_member_role()` (ACTIVE or higher with a live plan);
 * the case decided `approve_badge`; the `moderation_actions` row. Locks the application and the
 * case; answers a refusal, writing nothing, when they are not in a state to approve.
 */
export const approveBadgeApplication = async (
  tx: Tx,
  input: BadgeApprovalInput,
): Promise<BadgeApprovalResult> => {
  const { applicationId, decidedBy } = input;
  const [app] = await tx.execute<{ user_id: string; status: string }>(sql`
    SELECT user_id, status::text AS status FROM badge_applications
     WHERE id = ${applicationId}::uuid
     FOR UPDATE`);
  const [kase] = app
    ? await tx.execute<CaseState>(sql`
        SELECT id, status::text AS status, claimed_by FROM moderation_cases
         WHERE kind = ${BADGE_REVIEW_CASE_KIND}::case_kind_t AND source_table = ${SOURCE}
           AND source_id = ${applicationId}::uuid
         FOR UPDATE`)
    : [];
  const refusal = approvalRefusal(app?.status ?? null, kase ?? null, decidedBy);
  if (refusal || !app || !kase) return refusal ?? { ok: false, reason: 'not_found' };

  const auto = decidedBy.kind === 'system';
  const adminId = decidedBy.kind === 'admin' ? decidedBy.adminId : null;
  await tx.execute(sql`
    UPDATE badge_applications
       SET status = 'approved', decided_at = now(), reviewer_admin_id = ${adminId}::uuid,
           fix_step = NULL, decision_reason_code = NULL, member_message_key = NULL,
           decision_note = ${input.decisionNote ?? null}, is_fraud = false
           ${auto ? sql`, auto_decided = true` : sql``}
     WHERE id = ${applicationId}::uuid`);
  // The verified flag, then the badge grant through the entitlement service (MOD-10 rule 4,
  // migration 0115), which recomputes the role from compute_member_role().
  await tx.execute(sql`
    UPDATE users SET is_verified = true, verified_at = COALESCE(verified_at, now())
     WHERE id = ${app.user_id}::uuid`);
  await tx.execute(sql`
    SELECT grant_entitlement(${app.user_id}::uuid, 'badge', ${applicationId}::uuid, NULL, NULL, NULL,
                             'badge_approved', ${decidedBy.kind}::actor_kind_t, ${adminId}::uuid)`);
  const [role] = await tx.execute<{ role: string }>(sql`
    SELECT role::text AS role FROM users WHERE id = ${app.user_id}::uuid`);
  await tx.execute(sql`
    UPDATE moderation_cases
       SET status = 'decided', decided_at = now(), decision = 'approve_badge'
           ${auto ? sql`, auto_decided = true` : sql``}
     WHERE id = ${kase.id}::uuid`);
  await tx.execute(sql`
    INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                    target_id, action, reason_code, note)
    VALUES (${kase.id}::uuid, ${decidedBy.kind}::actor_kind_t, ${adminId}::uuid,
            ${app.user_id}::uuid, 'badge_application', ${applicationId}::uuid, 'approve_badge',
            ${input.reasonCode ?? 'approve_badge'}, ${input.actionNote ?? null})`);
  // MOD-06 rule 23 (P-0967): approving a forced re-verification's application completes the
  // request and closes the case that recorded it.
  const [request] = await tx.execute<{ case_id: string | null }>(sql`
    UPDATE reverification_requests
       SET status = 'completed', completed_at = now()
     WHERE badge_application_id = ${applicationId}::uuid AND status = 'open'
    RETURNING case_id::text AS case_id`);
  if (request?.case_id) {
    await tx.execute(sql`
      UPDATE moderation_cases SET status = 'closed' WHERE id = ${request.case_id}::uuid`);
  }
  return {
    ok: true,
    applicationId,
    memberId: app.user_id,
    previousStatus: app.status,
    caseId: kase.id,
    role: role!.role,
    autoDecided: auto,
  };
};

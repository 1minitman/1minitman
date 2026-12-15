import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { BadgePayment, BadgeRefundView } from '../application/badge-payment';
import { effectiveSteps, withStep, type BadgeStep } from '../domain/steps';
import { SERVER_REPLAY_KINDS } from '../domain/pending-replay';
import { fixStepRedone, missingBeforePay, slaHoursOf } from '../domain/submission';
import { derivedState, readApplicationView, type BadgeApplicationView } from './application-store';
import type { BadgeOverview } from './badge-store';
import type { PendingReplay } from './pending-replay';

// Submit, status and fix (MOD-06-API-05, P-0415, TRX-224; plan §4.3 rules 2, 11, 12, 14, 15).
// Each runs in one member transaction with the open application locked:
// - submit (B9): a `draft` with every step but `pay` done (TRX-221's one rule) and a paid purchase
//   (`BadgePayment`) becomes `submitted` with `sla_due_at = now + badge.sla_hours`, opens the A12
//   review case and refreshes the role to PENDING_REVIEW.
// - fix (B10): a `needs_fix` whose one `fix_step` is redone goes back to `submitted` with a new SLA
//   and its case re-queued; no new charge. `reminder_sent_at` is cleared, so the review reminder
//   (`badge.reminders`) can follow, as the needs-fix decision clears it for its own reminder.
// - status (B10): the open application, else the latest.
// The submit and fix notices have no template yet (GAP-MOD06-20, PLACEHOLDER): none is sent.

export interface BadgeSubmitted {
  application: BadgeApplicationView;
}

export interface BadgeStatusView {
  status: string;
  fix_step: BadgeStep | null;
  member_message_key: string | null;
  sla_hours: number;
  refund: BadgeRefundView | null;
  /** TRX-229: a client-kind pending action, delivered once after approval. */
  pending_action: BadgeOverview['pending_action'];
}

export interface SubmissionStore {
  submit(memberId: string): Promise<BadgeSubmitted>;
  fix(memberId: string): Promise<BadgeSubmitted>;
  status(memberId: string): Promise<BadgeStatusView>;
}

type OpenRow = {
  id: string;
  status: string;
  steps_done: string[];
  fix_step: BadgeStep | null;
};

const lockOpen = async (tx: Tx, memberId: string): Promise<OpenRow | undefined> => {
  const [row] = await tx.execute<OpenRow>(sql`
    SELECT id::text AS id, status::text AS status, steps_done::text[] AS steps_done,
           fix_step::text AS fix_step
      FROM badge_applications
     WHERE user_id = ${memberId}::uuid
       AND status IN ('draft', 'submitted', 'in_review', 'needs_fix')
       FOR UPDATE`);
  return row;
};

const slaHours = async (tx: Tx): Promise<number> => {
  const [row] = await tx.execute<{ value: unknown }>(sql`
    SELECT value FROM remote_config WHERE key = 'badge.sla_hours'`);
  return slaHoursOf(row?.value);
};

/**
 * The A12 review case (agreed with MOD-06-API-07): one per application. A fix re-queues it: back to
 * `queued` with the new SLA and no claim; the earlier decision and QA columns stay as history.
 */
const queueCase = async (tx: Tx, applicationId: string): Promise<void> => {
  await tx.execute(sql`
    INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority,
                                  country, status, sla_due_at)
    SELECT 'badge_review', b.user_id, 'badge_applications', b.id, 3, u.country, 'queued',
           b.sla_due_at
      FROM badge_applications b JOIN users u ON u.id = b.user_id
     WHERE b.id = ${applicationId}::uuid
    ON CONFLICT (kind, source_table, source_id) DO UPDATE
       SET status = 'queued', claimed_by = NULL, claimed_at = NULL,
           sla_due_at = EXCLUDED.sla_due_at, updated_at = now()`);
};

const refreshRole = (tx: Tx, memberId: string, reason: string) =>
  tx.execute(sql`SELECT refresh_member_role(${memberId}::uuid, ${reason})`);

const submitted = async (tx: Tx, memberId: string): Promise<BadgeSubmitted> => {
  const application = await readApplicationView(tx, memberId);
  if (!application) throw new Error('the application vanished inside its own transaction');
  return { application };
};

/** What the member did after the needs-fix decision (rule 14), for the derived fix steps. */
const sinceDecision = async (tx: Tx, memberId: string, applicationId: string) => {
  const [row] = await tx.execute<{ photo: boolean; profile: boolean }>(sql`
    WITH d AS (SELECT decided_at FROM badge_applications WHERE id = ${applicationId}::uuid)
    SELECT
      EXISTS (
        SELECT 1 FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id, d
         WHERE pm.user_id = ${memberId}::uuid AND pm.is_main AND a.user_id = ${memberId}::uuid
           AND a.status = 'active' AND a.deleted_at IS NULL
           AND greatest(pm.updated_at, a.created_at) > d.decided_at
      ) AS photo,
      EXISTS (
        SELECT 1 FROM profiles p, d
         WHERE p.user_id = ${memberId}::uuid AND p.updated_at > d.decided_at
      ) AS profile`);
  return { newMainPhotoAccepted: row?.photo === true, profileChanged: row?.profile === true };
};

const SERVER_KINDS = `{${[...SERVER_REPLAY_KINDS].join(',')}}`;
const iso = (column: string) =>
  sql`to_char(${sql.identifier(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * TRX-229 (coordinator, 12 Dec 2026): after approval, the open client-kind action is handed to the
 * app once and completed in the same read.
 */
const deliverClientAction = async (
  tx: Tx,
  memberId: string,
): Promise<BadgeStatusView['pending_action']> => {
  const [action] = await tx.execute<NonNullable<BadgeStatusView['pending_action']>>(sql`
    UPDATE pending_actions SET completed_at = now()
     WHERE id = (SELECT id FROM pending_actions
                  WHERE user_id = ${memberId}::uuid AND gate = 'black_badge'
                    AND completed_at IS NULL AND expires_at > now()
                    AND NOT (kind = ANY(${SERVER_KINDS}::text[]))
                  ORDER BY created_at DESC LIMIT 1
                    FOR UPDATE SKIP LOCKED)
    RETURNING kind, gate, target_user_id::text AS target_user_id, target_ref::text AS target_ref,
              ${iso('created_at')} AS created_at, ${iso('expires_at')} AS expires_at`);
  return action ?? null;
};

export const postgresSubmissionStore = (
  database: Database,
  payment: BadgePayment,
  replay?: PendingReplay,
): SubmissionStore => ({
  submit: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [user] = await tx.execute<{ status: string }>(sql`
        SELECT status::text AS status FROM users WHERE id = ${memberId}::uuid`);
      if (user?.status === 'restricted') throw new ProblemError('restricted');
      const open = await lockOpen(tx, memberId);
      if (open && open.status !== 'draft') throw new ProblemError('badge_already_submitted');
      const { steps_done } = effectiveSteps(
        open?.steps_done ?? [],
        await derivedState(tx, memberId),
      );
      const missing = missingBeforePay(steps_done);
      if (!open || missing.length > 0) {
        throw new ProblemError('badge_steps_incomplete', {
          detail: `Steps not done: ${(open ? missing : ['phone']).join(', ')}.`,
        });
      }
      const paid = await payment.paidBadgeTransaction(tx, memberId, open.id);
      if (!paid) throw new ProblemError('payment_required');
      const hours = await slaHours(tx);
      const stored = withStep(open.steps_done, 'pay');
      await tx.execute(sql`
        UPDATE badge_applications
           SET status = 'submitted', payment_transaction_id = ${paid.transactionId}::uuid,
               steps_done = ${`{${stored.join(',')}}`}::badge_step_t[], current_step = 'pay',
               submitted_at = now(), sla_due_at = now() + make_interval(hours => ${hours}::int),
               updated_at = now()
         WHERE id = ${open.id}::uuid`);
      await queueCase(tx, open.id);
      await refreshRole(tx, memberId, 'badge_submitted');
      return submitted(tx, memberId);
    }),

  fix: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const open = await lockOpen(tx, memberId);
      if (open?.status !== 'needs_fix' || !open.fix_step) throw new ProblemError('illegal_state');
      const { steps_done } = effectiveSteps(open.steps_done, await derivedState(tx, memberId));
      const since = await sinceDecision(tx, memberId, open.id);
      if (!fixStepRedone(open.fix_step, steps_done, since)) {
        throw new ProblemError('badge_steps_incomplete', {
          detail: `Redo the step: ${open.fix_step}.`,
        });
      }
      const hours = await slaHours(tx);
      await tx.execute(sql`
        UPDATE badge_applications
           SET status = 'submitted', current_step = 'pay', reminder_sent_at = NULL,
               sla_due_at = now() + make_interval(hours => ${hours}::int), updated_at = now()
         WHERE id = ${open.id}::uuid`);
      await queueCase(tx, open.id);
      await refreshRole(tx, memberId, 'badge_resubmitted');
      return submitted(tx, memberId);
    }),

  status: async (memberId) => {
    // TRX-229: a verified member's open Like or Somewhat replays here too (crash recovery).
    await replay?.replay(memberId);
    return withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{
        status: string;
        fix_step: BadgeStep | null;
        member_message_key: string | null;
        refund_id: string | null;
      }>(sql`
        SELECT status::text AS status, fix_step::text AS fix_step, member_message_key,
               refund_id::text AS refund_id
          FROM badge_applications WHERE user_id = ${memberId}::uuid
         ORDER BY (status IN ('draft', 'submitted', 'in_review', 'needs_fix')) DESC,
                  started_at DESC, id DESC
         LIMIT 1`);
      if (!row) throw new ProblemError('not_found');
      const decided = row.status === 'needs_fix' || row.status === 'not_approved';
      return {
        status: row.status,
        fix_step: row.status === 'needs_fix' ? row.fix_step : null,
        member_message_key: decided ? row.member_message_key : null,
        sla_hours: await slaHours(tx),
        refund:
          row.status === 'not_approved' ? await payment.refundStatus(tx, row.refund_id) : null,
        pending_action: row.status === 'approved' ? await deliverClientAction(tx, memberId) : null,
      };
    });
  },
});

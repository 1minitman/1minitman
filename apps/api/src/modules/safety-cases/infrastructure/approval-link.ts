import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { ApprovalAuditFn } from '../../admin-access';
import { decideCases } from '../../review-queue';
import type { CaseDecidedHook } from '../application/ports';
import { queueReportReviewedNotice, resolveReport, sourceOf } from './case-store';

// P-0681 (TRX-461; MOD-09 plan rule 20): a ban decided in a case waits for its second admin in
// `moderation_cases.pending_approval_id`. These run inside the approval's own transaction, called
// by MOD-05's ban executor through its `CaseLinkPort`.

/** The case side of MOD-05's `CaseLinkPort`. */
export const caseApprovalLink = (deps: { onDecided?: CaseDecidedHook } = {}) => ({
  /**
   * The approved ban ran: the case it waits for is decided `ban`, its report resolved `actioned`
   * with the reporter's notice (rule 18), as a ban applied at once would be. A case no longer
   * waiting for this request (decided otherwise meanwhile) keeps its state; the ban's action row
   * names it either way.
   */
  async banExecuted(
    tx: Tx,
    input: {
      caseId: string;
      approvalId: string;
      actionId: string;
      reasonCode: string;
      requestedBy: string;
      audit: ApprovalAuditFn;
    },
  ): Promise<void> {
    const [row] = await tx.execute<{ status: string }>(sql`
      UPDATE moderation_cases SET pending_approval_id = NULL
       WHERE id = ${input.caseId}::uuid AND pending_approval_id = ${input.approvalId}::uuid
      RETURNING status::text AS status`);
    if (!row) return;
    const decided = await decideCases(tx, [input.caseId], 'ban');
    if (decided.length === 0) return;
    const source = await sourceOf(tx, input.caseId);
    await resolveReport(tx, source, 'actioned', input.reasonCode);
    if (source.source_table === 'reports') {
      await queueReportReviewedNotice(tx, source.source_id);
    }
    await input.audit({
      action: 'case.decide',
      targetType: 'moderation_case',
      targetId: input.caseId,
      approvalId: input.approvalId,
      before: { status: row.status, pending_approval_id: input.approvalId },
      after: {
        decision: 'ban',
        reason_code: input.reasonCode,
        status: 'decided',
        action_id: input.actionId,
        pending_approval_id: null,
      },
      plain: ['status', 'pending_approval_id', 'decision', 'reason_code', 'action_id'],
    });
    await deps.onDecided?.(tx, {
      caseId: input.caseId,
      decision: 'ban',
      actorId: input.requestedBy,
    });
  },

  /**
   * The request was rejected or cancelled: the case stops waiting and stays claimed by its
   * moderator, who may decide again (coordinator, 20 Dec 2026). The bell is the approval's own.
   */
  async approvalClosed(
    tx: Tx,
    input: {
      caseId: string;
      approvalId: string;
      status: 'rejected' | 'cancelled' | 'expired';
      audit: ApprovalAuditFn;
    },
  ): Promise<void> {
    const cleared = await tx.execute(sql`
      UPDATE moderation_cases SET pending_approval_id = NULL
       WHERE id = ${input.caseId}::uuid AND pending_approval_id = ${input.approvalId}::uuid
      RETURNING id`);
    if (cleared.length === 0) return;
    await input.audit({
      action: 'case.approval_closed',
      targetType: 'moderation_case',
      targetId: input.caseId,
      approvalId: input.approvalId,
      before: { pending_approval_id: input.approvalId },
      after: { pending_approval_id: null, approval_status: input.status },
      plain: ['pending_approval_id', 'approval_status'],
    });
  },
});

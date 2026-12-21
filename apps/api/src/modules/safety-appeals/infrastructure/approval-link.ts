import { enqueueNotification, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { ApprovalAuditFn } from '../../admin-access';
import { decideCases } from '../../review-queue';

// P-0681 (TRX-461; MOD-09 plan rule 25): overturning a ban goes through the unban approval, and
// the appeal waits for it on its case's `pending_approval_id`. These run inside the approval's
// own transaction, called by MOD-05's unban executor through its `CaseLinkPort`.

/** The appeal side of MOD-05's `CaseLinkPort`. */
export const appealApprovalLink = () => ({
  /**
   * The approved unban ran: the appeal it waits for is overturned as the admin decided it (their
   * note and member message, carried in the request), its case decided `unban`, and the member
   * told (N28). An appeal no longer waiting for this request keeps its state.
   */
  async unbanExecuted(
    tx: Tx,
    input: {
      appealId: string;
      caseId: string;
      approvalId: string;
      actionId: string;
      requestedBy: string;
      decisionNote: string | null;
      memberMessageKey: string | null;
      audit: ApprovalAuditFn;
    },
  ): Promise<void> {
    const cleared = await tx.execute(sql`
      UPDATE moderation_cases SET pending_approval_id = NULL
       WHERE id = ${input.caseId}::uuid AND pending_approval_id = ${input.approvalId}::uuid
      RETURNING id`);
    if (cleared.length === 0) return;
    const [appeal] = await tx.execute<{ id: string; user_id: string; status: string }>(sql`
      UPDATE appeals
         SET status = 'overturned', decided_by = ${input.requestedBy}::uuid, decided_at = now(),
             decision_note = ${input.decisionNote}, member_message_key = ${input.memberMessageKey}
       WHERE id = ${input.appealId}::uuid AND case_id = ${input.caseId}::uuid
         AND status = 'in_review'
      RETURNING id::text AS id, user_id::text AS user_id, 'in_review' AS status`);
    if (!appeal) return;
    await decideCases(tx, [input.caseId], 'unban');
    await enqueueNotification(tx, {
      templateCode: 'N28',
      recipient: { kind: 'member', userId: appeal.user_id },
      dedupeKey: `appeal:${appeal.id}`,
    });
    await input.audit({
      action: 'appeal.overturn',
      targetType: 'appeal',
      targetId: appeal.id,
      approvalId: input.approvalId,
      before: { status: 'in_review', pending_approval_id: input.approvalId },
      after: {
        status: 'overturned',
        case_decision: 'unban',
        action_id: input.actionId,
        pending_approval_id: null,
      },
      plain: ['status', 'case_decision', 'action_id', 'pending_approval_id'],
    });
  },

  /**
   * The unban was rejected or cancelled: the appeal stays `in_review` for its admin to decide
   * again (coordinator, 20 Dec 2026). The bell is the approval's own.
   */
  async approvalClosed(
    tx: Tx,
    input: {
      caseId: string;
      appealId: string;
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
      action: 'appeal.approval_closed',
      targetType: 'appeal',
      targetId: input.appealId,
      approvalId: input.approvalId,
      before: { status: 'in_review', pending_approval_id: input.approvalId },
      after: { status: 'in_review', pending_approval_id: null, approval_status: input.status },
      plain: ['status', 'pending_approval_id', 'approval_status'],
    });
  },
});

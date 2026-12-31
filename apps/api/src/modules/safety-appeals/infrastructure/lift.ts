import { ProblemError } from '../../../platform/errors';
import {
  liftSanctionInTx,
  type AccountSignal,
  type BillingPort,
} from '../../member-administration';
import type { ApprovalEngine } from '../../admin-access';
import { approvalActorOf } from '../../safety-cases/infrastructure/restrictions';
import type { LiftPort } from '../application/ports';
import { unavailableLift } from './placeholders';
import { errorLabel } from '../../../platform/logger';

/** What an overturn's follow-ups need after the appeal commits (as MOD-05's own lift). */
export interface AppealLiftDeps {
  /** MOD-05's account signal: `ent:{id}` cleared, then the member's sockets told. */
  signal: AccountSignal;
  /** The web subscription resumed when a suspension is lifted (GAP-MOD05-10). */
  billing: Pick<BillingPort, 'resumeWebSubscription'>;
  warn: (message: string, fields: Record<string, unknown>) => void;
  /** P-0681: a ban's overturn files MOD-05's unban in the appeal's own transaction (rule 25). */
  approvals?: Pick<ApprovalEngine, 'requestInTx'>;
}

/**
 * MOD-05's lift for an overturned appeal (P-0650, TRX-431; GAP-MOD09-56, partly closed): a
 * restriction or a suspension is lifted by MOD-05's own write (`liftSanctionInTx`) in the
 * appeal's transaction, its ledger row reversing the sanction's and naming the case (rule 21).
 * The paid days owed stay the appeal's `CreditPort` (rule 25; GAP-MOD09-57), so the lift itself
 * credits none. A ban's overturn answers 503 until P-0681 files its unban in the appeal's
 * transaction. The account signal and billing run after commit.
 */
export const mod05Lift = (deps: AppealLiftDeps): LiftPort => ({
  async lift(tx, actor, request, audit) {
    if (!audit) throw new Error("an appeal lift needs the appeal transaction's audit");
    if (request.kind === 'banned') {
      if (!deps.approvals || !request.caseId) {
        return unavailableLift.lift(tx, actor, request, audit);
      }
      // Rule 25 (P-0681, TRX-461): the unban waits for its second admin; its execution lifts the
      // ban and overturns the appeal with this decision's note and member message.
      const filed = await deps.approvals.requestInTx(tx, audit, approvalActorOf(actor.context), {
        action: 'member.unban',
        targetId: request.restrictionId,
        change: {
          member_id: request.memberId,
          appeal_id: request.appealId,
          case_id: request.caseId,
          decision_note: request.decisionNote ?? null,
          member_message_key: request.memberMessageKey ?? null,
        },
        reason: request.reason,
      });
      return {
        kind: 'pending_approval',
        approvalId: filed.approvalId,
        expiresAt: filed.expiresAt.toISOString(),
        afterCommit: filed.afterCommit,
      };
    }
    if (!request.restrictionId) throw new ProblemError('not_found');
    const outcome = await liftSanctionInTx(
      tx,
      audit,
      request.kind,
      { adminId: actor.adminId },
      request.memberId,
      request.restrictionId,
      { reason: request.reason, creditDays: 0 },
      request.caseId ? { caseId: request.caseId } : {},
    );
    const { memberId } = request;
    const steps: (() => Promise<void>)[] = [
      ...(request.kind === 'suspended' ? [() => deps.billing.resumeWebSubscription(memberId)] : []),
      () => deps.signal.changed(memberId, outcome.sanction.account_status),
    ];
    return {
      kind: 'lifted',
      actionId: outcome.actionId,
      afterCommit: async () => {
        for (const step of steps) {
          try {
            await step();
          } catch (error) {
            deps.warn('appeal lift follow-up failed after commit', {
              error: errorLabel(error),
            });
          }
        }
      },
    };
  },
});

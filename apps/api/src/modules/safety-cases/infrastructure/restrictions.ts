import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import {
  createSanctionInTx,
  MINOR_CATEGORY,
  parseSanctionDurations,
  type AccountSignal,
  type BillingPort,
  type MemberSessionRevoker,
  type SanctionInput,
  type SanctionLink,
  type SessionDenyList,
} from '../../member-administration';
import type { ApprovalEngine, AuditContext } from '../../admin-access';
import type { RestrictionPort } from '../application/ports';

/** The approval engine's requester, from the decision's own audit context (P-0681). */
export const approvalActorOf = (context: AuditContext) => {
  if (context.actorKind !== 'admin' || !context.sessionId) {
    throw new Error('a ban request from a case needs the deciding admin and their session');
  }
  return {
    adminId: context.adminId,
    sessionId: context.sessionId,
    caller: {
      ip: context.ip ?? null,
      userAgent: context.userAgent ?? null,
      ...(context.requestId ? { requestId: context.requestId } : {}),
    },
  };
};

/**
 * Coordinator, 20 Dec 2026: filing a ban needs `users.ban` in a scope that covers the member; a
 * reviewer or admin without it is told to escalate the case to a trust and safety lead.
 */
export const banPermissionHelp = (error: unknown): never => {
  if (error instanceof ProblemError && error.code === 'permission') {
    throw new ProblemError('permission', {
      ...error.details,
      detail:
        'Filing a ban needs the users.ban permission. Escalate the case to a trust and safety lead, who can file it.',
    });
  }
  throw error;
};

/**
 * PLACEHOLDER (GAP-MOD09-40): MOD-05's restrict, suspend and ban commands (#395, #403) are not on
 * `develop`, so a case decision that sanctions a member answers 503 `dependency_unavailable` and
 * changes nothing (the transaction rolls back). Swap this for an adapter over MOD-05's commands
 * when they merge. It refuses the same way in every environment: no sanction is faked.
 */
export const unavailableRestrictions: RestrictionPort = {
  apply() {
    return Promise.reject(
      new ProblemError('dependency_unavailable', {
        detail: 'Sanctions from a case are not available yet. Dismiss or escalate instead.',
      }),
    );
  },
};

/** What a case sanction's follow-ups need after the case commits (as MOD-05's own service). */
export interface CaseRestrictionDeps {
  /** MOD-03's session tokens: a suspension ends the member's sessions in the case's transaction. */
  revoker: MemberSessionRevoker;
  /** After commit: the ended sessions on `sess:deny:{id}`. */
  denyList: SessionDenyList;
  /** MOD-05's account signal: `ent:{id}` cleared, then the member's sockets told. */
  signal: AccountSignal;
  /** The web subscription paused on a suspension (GAP-MOD05-10: a no-op until MOD-10's adapter). */
  billing: Pick<BillingPort, 'pauseWebSubscription'>;
  /** `safety.sanction_durations`, read per decision. */
  durations: () => Promise<unknown>;
  /** P-0681: a ban waits for its second admin, filed in the case's own transaction (rule 20). */
  approvals?: Pick<ApprovalEngine, 'requestInTx'>;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

/** Runs each follow-up in turn; a failure is logged and never undoes the committed sanction. */
const followUps =
  (warn: CaseRestrictionDeps['warn'], steps: (() => Promise<void>)[]) => async () => {
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        warn('case sanction follow-up failed after commit', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

/**
 * MOD-05's commands for a case decision (P-0650, TRX-431; GAP-MOD09-40, partly closed): a
 * restriction or a suspension is MOD-05's own write (`createSanctionInTx`) in the case's
 * transaction, its `moderation_actions` row naming the case and the ladder (rule 26); a warning
 * is a `moderation_actions` row only. Rule 15 holds here as on A11: a reason of the `minor`
 * category is refused for anything but a ban, a warning included. A ban answers 503 until P-0681 files its approval
 * in the case's transaction. Sessions denied, the account signal and billing run after commit.
 */
export const mod05Restrictions = (deps: CaseRestrictionDeps): RestrictionPort => ({
  async apply(tx, actor, request, audit) {
    if (!audit) throw new Error("a case sanction needs the case transaction's audit");
    if (request.action === 'ban') {
      if (!deps.approvals) return unavailableRestrictions.apply(tx, actor, request, audit);
      // Rule 20 (P-0681, TRX-461): MOD-05's `member.ban` request, in this transaction; the
      // approval's execution decides the case. Rule 15's ban-only reasons pass as on A11.
      const filed = await deps.approvals
        .requestInTx(tx, audit, approvalActorOf(actor.context), {
          action: 'member.ban',
          targetId: request.memberId,
          change: {
            reason_code: request.reasonCode,
            case_id: request.caseId,
            ...(request.ladderSuggestion !== undefined
              ? { ladder_suggestion: request.ladderSuggestion }
              : {}),
            ...(request.offLadderReason !== undefined
              ? { off_ladder_reason: request.offLadderReason }
              : {}),
          },
          reason: request.note ?? `Case ${request.caseId}`,
        })
        .catch(banPermissionHelp);
      return {
        kind: 'pending_approval',
        approvalId: filed.approvalId,
        expiresAt: filed.expiresAt.toISOString(),
        afterCommit: filed.afterCommit,
      };
    }
    const link: SanctionLink = {
      caseId: request.caseId,
      ...(request.ladderSuggestion !== undefined
        ? { ladderSuggestion: request.ladderSuggestion }
        : {}),
      ...(request.offLadderReason !== undefined
        ? { offLadderReason: request.offLadderReason }
        : {}),
    };
    const reason = request.note ?? `Case ${request.caseId}`;
    if (request.action === 'warn') {
      // Rule 15: an under-18 finding is a ban, so a warning refuses a `minor`-category reason as a
      // restriction and a suspension do (coordinator, 18 Dec 2026).
      const [catalogued] = await tx.execute<{ category: string | null }>(sql`
        SELECT category FROM decision_reasons
         WHERE domain = 'sanction' AND code = ${request.reasonCode}`);
      if (catalogued?.category === MINOR_CATEGORY) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'reason_code',
              code: 'not_allowed',
              message: 'An under-18 finding is a ban, never a warning',
            },
          ],
        });
      }
      // A warning changes no account state: the ledger row only (coordinator, 18 Dec 2026).
      const [row] = await tx.execute<{ id: string }>(sql`
        INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                        target_id, action, reason_code, note, ladder_suggestion,
                                        off_ladder_reason)
        VALUES (${request.caseId}::uuid, 'admin', ${actor.adminId}::uuid,
                ${request.memberId}::uuid, 'user', ${request.memberId}::uuid, 'warn',
                ${request.reasonCode}, ${reason},
                ${link.ladderSuggestion === undefined ? null : JSON.stringify(link.ladderSuggestion)}::jsonb,
                ${link.offLadderReason ?? null})
        RETURNING id::text AS id`);
      return { kind: 'applied', actionId: row!.id };
    }
    const durations = parseSanctionDurations(await deps.durations());
    let input: SanctionInput = { reasonCode: request.reasonCode, reason };
    if (request.action === 'restrict') {
      input = {
        ...input,
        ...(request.scope ? { scope: request.scope } : {}),
        ...(request.durationHours !== undefined ? { durationHours: request.durationHours } : {}),
      };
    } else if (request.durationHours !== undefined) {
      // A11 offers a suspension in whole days; a case gives hours.
      if (request.durationHours % 24 !== 0) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'duration_hours',
              code: 'not_allowed',
              message: 'A suspension is given in whole days (a multiple of 24 hours)',
            },
          ],
        });
      }
      input = { ...input, days: request.durationHours / 24 };
    }
    const kind = request.action === 'restrict' ? 'restricted' : 'suspended';
    const outcome = await createSanctionInTx(
      tx,
      audit,
      { revoker: deps.revoker },
      kind,
      { adminId: actor.adminId },
      request.memberId,
      input,
      durations,
      link,
    );
    const memberId = request.memberId;
    return {
      kind: 'applied',
      actionId: outcome.actionId,
      afterCommit: followUps(deps.warn, [
        () =>
          outcome.revokedSessions.length > 0
            ? deps.denyList.deny(outcome.revokedSessions)
            : Promise.resolve(),
        ...(kind === 'suspended' ? [() => deps.billing.pauseWebSubscription(memberId)] : []),
        () => deps.signal.changed(memberId, outcome.sanction.account_status),
      ]),
    };
  },
});

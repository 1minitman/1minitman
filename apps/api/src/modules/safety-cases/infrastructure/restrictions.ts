import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { Tx } from '@1minitman/db';
import {
  createSanctionInTx,
  liftSanctionInTx,
  MINOR_CATEGORY,
  parseSanctionDurations,
  type AccountSignal,
  type BillingPort,
  type MemberSessionRevoker,
  type SanctionInput,
  type SanctionLink,
  type SessionDenyList,
} from '../../member-administration';
import type { ApprovalEngine, AuditContext, AuditFn } from '../../admin-access';
import type { CaseActor, RestrictionPort } from '../application/ports';
import { errorLabel } from '../../../platform/logger';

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
      new ProblemError(
        'dependency_unavailable',
        {
          detail: 'Sanctions from a case are not available yet. Dismiss or escalate instead.',
        },
        { expected: true },
      ),
    );
  },
};

/**
 * P-0680 (TRX-460): the automatic restriction a case holds, if any: the live `restricted` row that
 * `abuse.auto_restrict` made for this case (its `moderation_actions` row is the system's and names
 * the case; source `rules_engine` or `money_reports`; no end, pending review). Locked, so two
 * decisions on it take turns.
 */
export const heldAutomaticRestriction = async (
  tx: Tx,
  caseId: string,
): Promise<{ id: string; memberId: string } | null> => {
  const [row] = await tx.execute<{ id: string; member_id: string }>(sql`
    SELECT r.id::text AS id, r.user_id::text AS member_id
      FROM account_restrictions r
      JOIN moderation_actions m ON m.id = r.action_id
     WHERE m.case_id = ${caseId}::uuid AND m.actor_kind = 'system'
       AND r.kind = 'restricted' AND r.lifted_at IS NULL
       AND r.source IN ('rules_engine', 'money_reports')
     ORDER BY r.created_at, r.id
     LIMIT 1
       FOR UPDATE OF r`);
  return row ? { id: row.id, memberId: row.member_id } : null;
};

/** What a case holding an automatic restriction cannot do: warn and leave it in place. */
const AUTOMATIC_WARN_REFUSED =
  'This case holds an automatic restriction pending review: dismiss it to lift the restriction, or restrict, suspend or ban to replace it.';

/** What a case sanction's follow-ups need after the case commits (as MOD-05's own service). */
export interface CaseRestrictionDeps {
  /** MOD-03's session tokens: a suspension ends the member's sessions in the case's transaction. */
  revoker: MemberSessionRevoker;
  /** After commit: the ended sessions on `sess:deny:{id}`. */
  denyList: SessionDenyList;
  /** MOD-05's account signal: `ent:{id}` cleared, then the member's sockets told. */
  signal: AccountSignal;
  /** The web subscription paused on a suspension (MOD-10's adapter since P-1284; GAP-MOD05-10). */
  billing: Pick<BillingPort, 'pauseWebSubscription'>;
  /**
   * `safety.sanction_durations`, read per decision on the decision's own transaction (P-1411,
   * TRX-1186): never a second connection of the pool while the transaction holds one.
   */
  durations: (tx: Tx) => Promise<unknown>;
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
          error: errorLabel(error),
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
/**
 * `safety.sanction_durations` read on the decision's transaction (P-1411), `{}` while unset:
 * `parseSanctionDurations` checks its shape, as it did behind the platform config's cache.
 */
export const sanctionDurationsOn = async (tx: Tx): Promise<unknown> => {
  const [row] = await tx.execute<{ value: unknown }>(
    sql`SELECT value FROM remote_config WHERE key = 'safety.sanction_durations'`,
  );
  return row?.value ?? {};
};

export const mod05Restrictions = (deps: CaseRestrictionDeps): RestrictionPort => {
  const releaseAutomatic = async (
    tx: Tx,
    actor: CaseActor,
    request: { caseId: string; note?: string },
    audit: AuditFn,
  ): Promise<{ lifted: boolean; afterCommit?: () => Promise<void> }> => {
    const held = await heldAutomaticRestriction(tx, request.caseId);
    if (!held) return { lifted: false };
    const outcome = await liftSanctionInTx(
      tx,
      audit,
      'restricted',
      { adminId: actor.adminId },
      held.memberId,
      held.id,
      { reason: request.note ?? `Case ${request.caseId}`, creditDays: 0 },
      { caseId: request.caseId },
    );
    return {
      lifted: true,
      afterCommit: followUps(deps.warn, [
        () => deps.signal.changed(held.memberId, outcome.sanction.account_status),
      ]),
    };
  };
  return {
    releaseAutomatic,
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
      // P-0680: an automatic restriction the case holds is lifted or replaced, never left behind.
      const held = await heldAutomaticRestriction(tx, request.caseId);
      const link: SanctionLink = {
        caseId: request.caseId,
        ...(request.ladderSuggestion !== undefined
          ? { ladderSuggestion: request.ladderSuggestion }
          : {}),
        ...(request.offLadderReason !== undefined
          ? { offLadderReason: request.offLadderReason }
          : {}),
        ...(request.restrictionSource !== undefined
          ? { restrictionSource: request.restrictionSource }
          : {}),
      };
      const reason = request.note ?? `Case ${request.caseId}`;
      if (request.action === 'warn') {
        if (held) {
          throw new ProblemError('validation', {
            errors: [{ path: 'decision', code: 'not_allowed', message: AUTOMATIC_WARN_REFUSED }],
          });
        }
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
      const durations = parseSanctionDurations(await deps.durations(tx));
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
      // The moderator's restriction or suspension replaces the automatic one: both stay in the
      // ledger, and the restriction's unique live slot is free for the moderator's.
      if (held) {
        await releaseAutomatic(
          tx,
          actor,
          { caseId: request.caseId, ...(request.note !== undefined ? { note: request.note } : {}) },
          audit,
        );
      }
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
  };
};

import type { MemberPrincipal } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { normalisedNote, normalisedReasons } from '../domain/deletions';
import type { DeletionInput, DeletionSessions, KeptStatus, MemberDeletionStore } from './ports';

/*
 * `POST /v1/me/deletion` and `DELETE /v1/me/deletion` (MOD-16-API-04; MOD-16 plan rules 13–17;
 * [UF §15.16], [CN account-rules]; TRX-407; coordinator rulings of 16 Dec 2026).
 *
 * Request, in one member transaction (rule 14): the deletion is scheduled through
 * request_account_deletion() (day 14, the re-auth method, the previous status, `deletion_pending`,
 * the profile hidden), every session of the member is locked, put on the deny list and revoked as
 * `deletion` (a deny-list failure rolls everything back: 503, TRX-144 (3)), and N20 is queued with
 * the date. `store_cancel_warned` is whether a store subscription is live (rule 16). The web plan is
 * cancelled by `erasure.run`, not here (ruling Q6). Fail closed: a re-auth window that cannot be
 * read, or names no method (one opened before the method was stored), writes nothing.
 *
 * Nothing logged here carries the member's reasons or note: the only log lines are the deny-list
 * and window failures, with the store's error message.
 */

export interface MemberDeletionDeps {
  store: MemberDeletionStore;
  sessions: DeletionSessions;
  logger: Logger;
  /**
   * After a request or a Keep commits, with the account's new status: the entitlement cache is
   * cleared and `account.restricted` and `entitlements.changed` reach the member's sockets (the
   * account signal; P-0801, GAP-MOD16-33). Its failure is logged and swallowed: the change stands.
   */
  statusChanged?: (memberId: string, status: KeptStatus) => Promise<void>;
}

export interface DeletionRequest {
  reasons: DeletionInput['reasons'];
  reasonNote?: string | null;
  storyOptIn: boolean;
}

export const createMemberDeletion = (deps: MemberDeletionDeps) => {
  const announce = async (memberId: string, status: KeptStatus) => {
    if (!deps.statusChanged) return;
    try {
      await deps.statusChanged(memberId, status);
    } catch (error) {
      deps.logger.warn('account status news not sent after a deletion change', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** Rules 13–16. Answers the erasure date. */
  const request = async (principal: MemberPrincipal, input: DeletionRequest): Promise<Date> => {
    const { memberId, sessionId } = principal;
    let method;
    try {
      method = await deps.sessions.reauthMethod(sessionId);
    } catch (error) {
      deps.logger.error('re-auth window unavailable, deletion refused', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new ProblemError('dependency_unavailable');
    }
    // Rule 13: the method is recorded, so a window that names none is not enough (ruling Q2).
    if (method === null || method === 'unknown') throw new ProblemError('reauth_required');
    const reauthMethod = method;

    const scheduledFor = await deps.store.inTransaction(memberId, async (tx) => {
      const storeWarned = await tx.storeSubscriptionLive();
      const due = await tx.schedule({
        reasons: normalisedReasons(input.reasons),
        note: normalisedNote(input.reasonNote),
        storyOptIn: input.storyOptIn,
        reauthMethod,
        storeWarned,
      });
      const ids = await tx.liveSessions();
      if (ids.length > 0) {
        try {
          await deps.sessions.deny(ids);
        } catch (error) {
          deps.logger.error('session deny list not written, deletion refused', {
            error: error instanceof Error ? error.message : String(error),
          });
          throw new ProblemError('dependency_unavailable');
        }
        await tx.endSessions(ids);
      }
      await tx.queueNotice(due);
      return due;
    });
    await announce(memberId, 'deletion_pending');
    return scheduledFor;
  };

  /** Rule 17: AS5 Keep. */
  const keep = async (memberId: string): Promise<void> => {
    await announce(memberId, await deps.store.keep(memberId));
  };

  return { request, keep };
};

export type MemberDeletion = ReturnType<typeof createMemberDeletion>;

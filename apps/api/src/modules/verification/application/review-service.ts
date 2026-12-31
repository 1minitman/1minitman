import type { ApprovalActor } from '../../admin-access';
import type {
  BadgeActor,
  BadgeDecisionBody,
  BadgeEvents,
  BadgeMemberSignal,
  BadgeQaVerdictBody,
  BadgeQueueQuery,
  BadgeReviewStore,
  BadgeReviewView,
  BadgeWriteEffects,
  BanAuthority,
  BanRequester,
} from './review-ports';
import { errorLabel } from '../../../platform/logger';

// A12 as a service (MOD-06-API-07): config read per request, the store's transaction, then what
// must follow a commit and never undo it: the stream events and "Also ban" (rule 16). A failed
// event is logged, not returned; a ban that is not asked is said in the answer.

export interface BadgeReviewDeps {
  store: BadgeReviewStore;
  /** `cases.claim_timeout_minutes`, read per request. */
  config: { claimTimeoutMinutes(): Promise<number> };
  events?: BadgeEvents;
  /** After an approval: clears the member's cached entitlements and tells their sockets. */
  signal?: BadgeMemberSignal;
  /** Absent: "Also ban" answers `ban_requested: false`, cause `unavailable`. */
  ban?: BanRequester;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

/** What "Also ban" needs from the route: the approval actor and the decider's authority. */
export interface AlsoBanContext {
  approvalActor: ApprovalActor;
  authority: BanAuthority;
}

export type BadgeReview = ReturnType<typeof createBadgeReview>;

export const createBadgeReview = (deps: BadgeReviewDeps) => {
  const warn = (what: string, error: unknown) => deps.warn?.(what, { error: errorLabel(error) });

  const settle = async (tasks: (Promise<void> | undefined)[], what: string) => {
    for (const result of await Promise.allSettled(tasks.filter(Boolean))) {
      if (result.status === 'rejected') warn(`${what} failed after commit`, result.reason);
    }
  };

  const claimed = (effects: BadgeWriteEffects, claimedBy: string | null) =>
    settle(
      [deps.events?.caseClaimed({ caseIds: effects.caseIds, claimedBy, country: effects.country })],
      'case.claimed',
    );

  /**
   * Rule 16 after the decision committed (coordinator, 12 Dec 2026: no privilege borrowing): the
   * request is made only when the decider holds `users.ban` (with re-auth) for the member, and
   * opens its own transaction. Whatever it answers, the decision stands.
   */
  const requestBan = async (
    actor: BadgeActor,
    alsoBan: AlsoBanContext,
    target: { memberId: string; caseId: string | null; country: string | null },
    reason: string,
  ): Promise<{ requested: boolean; cause: string | null; approvalId: string | null }> => {
    const refused = await alsoBan.authority({ country: target.country });
    if (refused) return { requested: false, cause: refused, approvalId: null };
    if (!deps.ban?.available()) return { requested: false, cause: 'unavailable', approvalId: null };
    let result: Awaited<ReturnType<BanRequester['request']>>;
    try {
      result = await deps.ban.request(alsoBan.approvalActor, { memberId: target.memberId, reason });
    } catch (error) {
      warn('member.ban request failed after the decision', error);
      return { requested: false, cause: 'unavailable', approvalId: null };
    }
    if (!result.ok) return { requested: false, cause: result.code, approvalId: null };
    if (target.caseId) {
      await deps.store
        .recordBanApproval(actor, target.caseId, result.approvalId)
        .catch((error: unknown) => warn('recording the ban approval failed', error));
    }
    return { requested: true, cause: null, approvalId: result.approvalId };
  };

  return {
    async queue(actor: BadgeActor, query: BadgeQueueQuery) {
      return deps.store.queue(actor, query, await deps.config.claimTimeoutMinutes());
    },
    qa: (actor: BadgeActor, query: BadgeQueueQuery) => deps.store.qa(actor, query),
    detail: (actor: BadgeActor, applicationId: string) => deps.store.detail(actor, applicationId),

    async claim(actor: BadgeActor, applicationId: string) {
      const outcome = await deps.store.claim(
        actor,
        applicationId,
        await deps.config.claimTimeoutMinutes(),
      );
      await claimed(outcome.effects, actor.adminId);
      return outcome.review;
    },

    async claimNext(actor: BadgeActor) {
      const outcome = await deps.store.claimNext(actor, await deps.config.claimTimeoutMinutes());
      await claimed(outcome.effects, actor.adminId);
      return outcome.review;
    },

    async release(actor: BadgeActor, applicationId: string) {
      const outcome = await deps.store.release(actor, applicationId);
      await claimed(outcome.effects, null);
      return outcome.review;
    },

    async decide(
      actor: BadgeActor,
      applicationId: string,
      input: BadgeDecisionBody,
      alsoBan?: AlsoBanContext,
    ): Promise<BadgeReviewView> {
      const outcome = await deps.store.decide(
        actor,
        applicationId,
        input,
        await deps.config.claimTimeoutMinutes(),
      );
      await settle(
        [deps.events?.queueCounts({ country: outcome.effects.country })],
        'queue.counts',
      );
      // GAP-MOD06-18 (P-0960): the badge is an entitlement, so the member's cached set is cleared
      // and their sockets told, after commit; a failure is logged and the decision stands.
      // P-0967: a failed forced re-verification withdraws the badge, so the same signal.
      const changed = outcome.approvedMemberId ?? outcome.withdrawnMemberId;
      if (changed) {
        await settle([deps.signal?.entitlementsChanged(changed)], 'entitlements.changed');
      }
      if (!outcome.ban) return outcome.review;
      const ban = alsoBan
        ? await requestBan(actor, alsoBan, outcome.ban, input.reason)
        : { requested: false, cause: 'permission', approvalId: null };
      const review = outcome.review;
      return {
        ...review,
        case:
          review.case && ban.approvalId
            ? { ...review.case, pending_approval_id: ban.approvalId }
            : review.case,
        ban_requested: ban.requested,
        ban_cause: ban.cause,
        ban_approval_id: ban.approvalId,
      };
    },

    verdict: (actor: BadgeActor, caseId: string, input: BadgeQaVerdictBody) =>
      deps.store.verdict(actor, caseId, input),
  };
};

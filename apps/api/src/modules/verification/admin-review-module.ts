import { ADMIN_CASE_CLAIMED, ADMIN_QUEUE_COUNTS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { AdminStreamHub } from '../../platform/realtime/sse-hub';
import type { AdminAccess } from '../admin-access';
import type { RemoteConfigReader } from '../platform-config';
import { createQueueRegistry, type QueueRegistry } from '../review-queue';
import type { BadgeEvents, BadgeMemberSignal, BanRequester } from './application/review-ports';
import { createBadgeReview, type BadgeReview } from './application/review-service';
import {
  BADGE_CASE_KIND,
  BADGE_PERMISSION,
  postgresBadgeReviewStore,
} from './infrastructure/review-store';

// MOD-06-API-07: A12, the Black Badge review, on the shared review
// queue (MOD-04-API-05, rulings R16 and R29); the stale-claim release is the worker's
// `cases.release_stale`, which covers every case kind.

/** A12's queue in the shared registry: the `badge_review` cases under `badges.review`. */
export const registerBadgeQueue = (registry: QueueRegistry): void => {
  registry.register({
    key: BADGE_CASE_KIND,
    caseKinds: [BADGE_CASE_KIND],
    permission: BADGE_PERMISSION,
  });
};

/**
 * The admin hub's `case.claimed` and `queue.counts`, to `badges.review`, each scoped by its case
 * as the review queue's reads match it (P-1236, TRX-1010): queue, country and claimant.
 */
export const badgeEvents = (hub: Pick<AdminStreamHub, 'publishToAll'>): BadgeEvents => {
  const scope = (country: string | null, owner: string | null = null) => ({
    rule: 'review' as const,
    queue: BADGE_CASE_KIND,
    ...(country ? { country } : {}),
    ...(owner ? { owner } : {}),
  });
  return {
    caseClaimed: async ({ caseIds, claimedBy, country }) => {
      if (caseIds.length === 0) return;
      await hub.publishToAll({
        type: ADMIN_CASE_CLAIMED,
        data: { queue: BADGE_CASE_KIND, case_ids: caseIds, media_id: null, claimed_by: claimedBy },
        permission: BADGE_PERMISSION,
        scope: scope(country, claimedBy),
      });
    },
    queueCounts: async ({ country }) => {
      await hub.publishToAll({
        type: ADMIN_QUEUE_COUNTS,
        data: { queue: BADGE_CASE_KIND },
        permission: BADGE_PERMISSION,
        scope: scope(country),
      });
    },
  };
};

/** The `member.ban` executor's action (MOD-05-API-06, #403). */
export const MEMBER_BAN_ACTION = 'member.ban';

/**
 * Rule 16 "Also ban" through A11's approval. The executor arrives with MOD-05-API-06 (#403);
 * until it is registered, `available()` is false and the decision answers `ban_requested: false`,
 * cause `unavailable` (GAP-MOD06-13).
 */
export const banRequesterFrom = (
  access: Pick<AdminAccess, 'approvalRegistry' | 'approvals'>,
): BanRequester => ({
  available: () => access.approvalRegistry.get(MEMBER_BAN_ACTION) !== undefined,
  async request(actor, { memberId, reason }) {
    const result = await access.approvals.request(actor, {
      action: MEMBER_BAN_ACTION,
      targetId: memberId,
      change: { reason_code: 'fake_identity' },
      reason,
    });
    return result.ok
      ? { ok: true, approvalId: result.approvalId }
      : { ok: false, code: result.code };
  },
});

export const createBadgeReviewModule = ({
  database,
  config,
  adminStream,
  ban,
  signal,
  logger,
  registry = createQueueRegistry(),
}: {
  database: Database;
  config: Pick<RemoteConfigReader, 'getOr'>;
  adminStream?: Pick<AdminStreamHub, 'publishToAll'>;
  ban?: BanRequester;
  /**
   * MOD-05's account signal: an approval clears `ent:{user_id}` and emits `entitlements.changed`.
   * Required, so a wiring that leaves it out does not compile (GAP-MOD06-18, P-0960).
   */
  signal: BadgeMemberSignal;
  logger: Logger;
  registry?: QueueRegistry;
}): BadgeReview => {
  registerBadgeQueue(registry);
  return createBadgeReview({
    store: postgresBadgeReviewStore(database),
    config: { claimTimeoutMinutes: () => config.getOr('cases.claim_timeout_minutes', 30) },
    ...(adminStream ? { events: badgeEvents(adminStream) } : {}),
    ...(ban ? { ban } : {}),
    signal,
    warn: (message, fields) => logger.warn(message, fields),
  });
};

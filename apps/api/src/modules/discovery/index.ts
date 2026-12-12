// Public face of the module: other code imports from here, never from inner folders.
// MOD-07: discovery and matching, the member side.
import type { RedisClient } from 'bun';
import type { Database, Tx } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import {
  noPendingActionCapture,
  type PendingActionCapture,
} from './application/pending-action-capture';
import type { PublishToUser, ReactionOutbox } from './application/ports';
import { createReactions, type Reactions } from './application/reactions';
import type { ServedSet } from './application/served-set';
import type { RestrictionCheck } from './application/shared-ports';
import { createSpecQuota, type SpecQuota } from './application/spec-quota';
import { postgresReactionStore } from './infrastructure/postgres-reaction-store';
import { postgresRestrictionCheck } from './infrastructure/postgres-restriction-check';
import { postgresSpecLedger } from './infrastructure/postgres-spec-ledger';
import { redisQuotaCache } from './infrastructure/redis-quota-cache';
import { redisServedSet } from './infrastructure/redis-served-set';

// MOD-07-API-04: reactions, undo, rewind; the served set
export {
  noPendingActionCapture,
  type PendingActionCapture,
  type PendingReaction,
} from './application/pending-action-capture';
export type { PairMatch, PublishToUser, ReactionOutbox, ReactionStore } from './application/ports';
export {
  reactionReplayer,
  REPLAYED_REACTION_KINDS,
  type PendingActionReplayerShape,
  type PendingActionToReplayShape,
  type ReplayOutcomeShape,
} from './application/reaction-replayer';
export {
  BLACK_BADGE_UPSELL,
  createReactions,
  GOLD_UPSELL,
  REACTION_RESTRICTION_SCOPES,
  hourBucket,
  outboxKeys,
  type ReactInput,
  type ReactionResult,
  type Reactions,
  type ReactionsDeps,
  type ReactionUndone,
} from './application/reactions';
export { previousDay, type ServedSet } from './application/served-set';
export type { RestrictionCheck, RestrictionScope } from './application/shared-ports';
export { mountReactionRoutes, type ReactionRoutesDeps } from './http/reaction-routes';
export { localDayIn, memberLocalDay } from './infrastructure/member-local-day';
export { postgresReactionStore } from './infrastructure/postgres-reaction-store';
export { postgresRestrictionCheck } from './infrastructure/postgres-restriction-check';
export {
  redisServedSet,
  SERVED_TIMEOUT_MS,
  SERVED_TTL_SECONDS,
  servedKey,
} from './infrastructure/redis-served-set';

// MOD-07-API-03: the daily spec-view quota. The deck reads `remaining()` and answers 402 with
// `capPayload()`; spending happens only on a reaction (no spend is exported).
export {
  capPayload,
  createSpecQuota,
  QUOTA_BLACK_BADGE_UPSELL,
  QUOTA_PREMIUM_UPSELL,
  quotaState,
  quotaUpsell,
  type QuotaCache,
  type QuotaExhaustedDetails,
  type QuotaSnapshot,
  type QuotaState,
  type SpecQuota,
  type SpecQuotaDeps,
  type SpecViewLedger,
  unverifiedRole,
} from './application/spec-quota';
export { postgresSpecLedger } from './infrastructure/postgres-spec-ledger';
export {
  QUOTA_TIMEOUT_MS,
  quotaExpiresAt,
  quotaKey,
  redisQuotaCache,
} from './infrastructure/redis-quota-cache';

export interface DiscoveryModuleDeps {
  database: Database;
  redis: Pick<RedisClient, 'send'>;
  outbox: ReactionOutbox;
  publish: PublishToUser;
  logger: Logger;
  /** Defaults to `noPendingActionCapture` (PLACEHOLDER, GAP-MOD07-18). */
  pendingCapture?: PendingActionCapture;
  /** Defaults to the Redis served set. */
  servedSet?: ServedSet;
  /** GAP-MOD07-21. Defaults to `postgresRestrictionCheck` in the reaction's transaction. */
  restrictionCheckFor?: (tx: Tx) => RestrictionCheck;
}

export const createDiscoveryModule = (
  deps: DiscoveryModuleDeps,
): { reactions: Reactions; servedSet: ServedSet; specQuota: SpecQuota } => {
  const servedSet = deps.servedSet ?? redisServedSet(deps.redis);
  const specLedger = postgresSpecLedger(deps.database);
  const quotaCache = redisQuotaCache(deps.redis);
  return {
    servedSet,
    specQuota: createSpecQuota({ ledger: specLedger, cache: quotaCache, logger: deps.logger }),
    reactions: createReactions({
      store: postgresReactionStore(deps.database),
      servedSet,
      pendingCapture: deps.pendingCapture ?? noPendingActionCapture,
      restrictionCheckFor: deps.restrictionCheckFor ?? postgresRestrictionCheck,
      outbox: deps.outbox,
      publish: deps.publish,
      logger: deps.logger,
      specLedger,
      quotaCache,
    }),
  };
};

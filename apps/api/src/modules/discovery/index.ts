// Public face of the module: other code imports from here, never from inner folders.
// MOD-07: discovery and matching, the member side.
import type { RedisClient } from 'bun';
import type { Database, Tx } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { LiveNumber } from '../../platform/settings';
import type { PendingActionCapture } from './application/pending-action-capture';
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
  pendingActionCaptureVia,
  type PendingActionCapture,
  type PendingActionStore,
  type PendingReaction,
} from './application/pending-action-capture';
export type { PairMatch, PublishToUser, ReactionOutbox, ReactionStore } from './application/ports';
export { reactionReplayer, REPLAYED_REACTION_KINDS } from './application/reaction-replayer';
export { pendingReactionCapture, pendingReactionReplay } from './pending-reactions';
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
export { createServedRecorder, type ServedRecorder } from './application/served-recorder';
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
  /** MOD-06's pending-action store, adapted (`pendingActionCaptureVia`; P-0776, GAP-MOD07-18). */
  pendingCapture: PendingActionCapture;
  /** Defaults to the Redis served set. */
  servedSet?: ServedSet;
  /** GAP-MOD07-21. Defaults to `postgresRestrictionCheck` in the reaction's transaction. */
  restrictionCheckFor?: (tx: Tx) => RestrictionCheck;
  /** The live `vendors.redis.command_timeout_ms` (P-1006); the coded 100 ms without it. */
  redisTimeoutMs?: LiveNumber;
}

export const createDiscoveryModule = (
  deps: DiscoveryModuleDeps,
): { reactions: Reactions; servedSet: ServedSet; specQuota: SpecQuota } => {
  // P-1156: a Redis without SMISMEMBER is logged once; the set then reads one id at a time.
  const servedSet =
    deps.servedSet ??
    redisServedSet(deps.redis, deps.redisTimeoutMs, '', (command, error) =>
      deps.logger.warn('redis refused a batched command; reading one key at a time', {
        command,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  const specLedger = postgresSpecLedger(deps.database);
  const quotaCache = redisQuotaCache(deps.redis, deps.redisTimeoutMs);
  return {
    servedSet,
    specQuota: createSpecQuota({ ledger: specLedger, cache: quotaCache, logger: deps.logger }),
    reactions: createReactions({
      store: postgresReactionStore(deps.database),
      servedSet,
      pendingCapture: deps.pendingCapture,
      restrictionCheckFor: deps.restrictionCheckFor ?? postgresRestrictionCheck,
      outbox: deps.outbox,
      publish: deps.publish,
      logger: deps.logger,
      specLedger,
      quotaCache,
    }),
  };
};

// MOD-07-API-02: the deck (services, ports, cache; mounted by the follow-up) and the shared ports.
export { createDeck, type Deck, type DeckDeps } from './application/deck';
export type {
  CandidateSource,
  CardRow,
  DeckCache,
  DeckReader,
  DeckTab,
  EntitlementCheck,
  PresenceReader,
  QuotaPort,
} from './application/deck-ports';
export {
  visibleSpecKeys,
  type CardPhotoSigner,
  type SpecConsent,
} from './application/shared-ports';
export {
  DECK_CACHE_SIZE,
  DECK_REFILL_BELOW,
  distanceBand,
  parseDistanceBands,
  type DeckCandidate,
} from './domain/deck';
export { postgresDeckReader } from './infrastructure/deck-reader';
export { redisDeckCache, redisDeckInvalidation, redisPresence } from './infrastructure/redis-deck';
export { visibleToViewer } from './infrastructure/visibility';

// MOD-07-API-05 (P-0431, TRX-235): the spec profile (mounted by the follow-up) and the hide list.
export {
  createHideList,
  createSpecProfiles,
  HIDDEN_LIST,
  type HiddenRow,
  type HideListDeps,
  type HiddenProfiles,
  type HideList,
  type SpecProfile,
  type SpecProfileReader,
  type SpecProfileRow,
  type SpecProfiles,
} from './application/spec-profile';
export { canOpenFullProfile, FULL_PROFILE_ROLES, incognitoAllows } from './domain/spec-profile';
export {
  mountHideRoutes,
  mountSpecProfileRoute,
  type HideRoutesDeps,
  type SpecProfileRoutesDeps,
} from './http/spec-profile-routes';
export {
  postgresHiddenProfiles,
  postgresSpecProfileReader,
} from './infrastructure/spec-profile-store';

// MOD-07-API-06 (P-0432, TRX-246): likes, the likes filter and the match read.
export {
  createLikes,
  createLikesSettings,
  type LikeItem,
  type LikeRow,
  type Likes,
  type LikesFilter,
  type LikesPage,
  type LikesQuery,
  type LikesReader,
  type LikesSettings,
  type LikesSummary,
  type UnreadBadge,
} from './application/likes';
export {
  createMatchViews,
  type MatchCard,
  type MatchReader,
  type MatchRow,
  type MatchView,
  type MatchViews,
} from './application/match-view';
export {
  decodeLikesCursor,
  DEFAULT_LIKES_FILTER,
  encodeLikesCursor,
  LIKES_PAGE_SIZE,
  parseKinds,
  SEE_WHO_ENTITLEMENT,
  SORT_FILTER_ENTITLEMENT,
  SORT_FILTER_UPSELL,
} from './domain/likes';
export {
  mountLikesListRoute,
  mountLikesRoutes,
  mountMatchViewRoute,
  type LikesListRoutesDeps,
  type LikesRoutesDeps,
  type MatchViewRoutesDeps,
} from './http/likes-routes';
export {
  postgresLikesReader,
  redisUnreadBadge,
  unreadBadgeKey,
} from './infrastructure/likes-store';
export { postgresMatchReader } from './infrastructure/match-store';
// P-0618 (TRX-403): the cards' photo signer and consent check, shared by the spec profile, the
// likes list and the match views (and the deck, P-0621).
export { databaseAppliedSpecConsent, variantCardPhotoSigner } from './infrastructure/card-ports';
// P-0621 (TRX-404): the deck's adapters and its route.
export {
  postgresCandidateSource,
  redisRefillQueue,
  resolverDeckEntitlements,
  specQuotaPort,
} from './infrastructure/deck-adapters';
export { mountDeckRoute, type DeckRouteDeps } from './http/deck-routes';

// MOD-07-API-07 (P-0433, TRX-236): D2 status.
export {
  blockedNoteCode,
  effectivePresence,
  INVISIBLE_ENTITLEMENT,
  INVISIBLE_UPSELL,
  PRESENCE_VALUES,
  type MemberStatus,
  type MemberStatusView,
  type Presence,
} from './domain/status';
export {
  createMemberStatus,
  type MemberStatusDeps,
  type MemberStatusService,
  type StatusStore,
} from './application/status';
export { postgresStatusStore } from './infrastructure/status-store';
export { mountStatusRoutes, type StatusRoutesDeps } from './http/status-routes';

// P-0437 (TRX-238): the live presence writer on the socket heartbeat.
export {
  createPresenceWriter,
  HIDDEN,
  isActiveNow,
  PRESENCE_PREF_TTL_SECONDS,
  PRESENCE_TTL_SECONDS,
  type LivePresenceStore,
  type PreferenceSource,
  type PresenceWriter,
  type SavedPreference,
} from './application/presence';
export {
  postgresPreferenceSource,
  presencePrefKey,
  redisLivePresence,
} from './infrastructure/presence-store';

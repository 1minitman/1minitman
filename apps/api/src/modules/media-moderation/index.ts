import { ADMIN_CASE_CLAIMED, ADMIN_QUEUE_COUNTS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { AdminStreamHub } from '../../platform/realtime/sse-hub';
import {
  clampDownloadSeconds,
  DEFAULT_DOWNLOAD_URL_SECONDS,
  type ObjectStorage,
} from '../../platform/storage/port';
import type { RemoteConfigReader } from '../platform-config';
import { createQueueRegistry, type QueueRegistry } from '../review-queue';
import { createModeration, type Moderation } from './application/moderation';
import type { MemberNotifier, ModerationEvents } from './application/ports';
import {
  MEDIA_CASE_KINDS,
  MODERATION_PERMISSION,
  postgresModerationStore,
  PROMPT_QUEUE,
} from './infrastructure/moderation-store';

// MOD-04-API-05 (TRX-206): A13 media and prompt moderation on the shared review queue.

/** A13's queues in the shared registry: one per case kind, and the prompt queue (no cases). */
export const registerModerationQueues = (registry: QueueRegistry): void => {
  for (const kind of MEDIA_CASE_KINDS) {
    registry.register({ key: kind, caseKinds: [kind], permission: MODERATION_PERMISSION });
  }
  registry.register({ key: PROMPT_QUEUE, caseKinds: [], permission: MODERATION_PERMISSION });
};

/**
 * The admin hub's `case.claimed` and `queue.counts`, to `media.moderate`, each scoped by its case
 * as the review queue's reads match it (P-1236, TRX-1010): queue, country and claimant.
 */
export const moderationEvents = (hub: Pick<AdminStreamHub, 'publishToAll'>): ModerationEvents => {
  const scope = (queue: string, country: string | null, owner: string | null = null) => ({
    rule: 'review' as const,
    queue,
    ...(country ? { country } : {}),
    ...(owner ? { owner } : {}),
  });
  return {
    caseClaimed: async ({ queue, caseIds, mediaId, claimedBy, country }) => {
      await hub.publishToAll({
        type: ADMIN_CASE_CLAIMED,
        data: { queue, case_ids: caseIds, media_id: mediaId, claimed_by: claimedBy },
        permission: MODERATION_PERMISSION,
        scope: scope(queue, country, claimedBy),
      });
    },
    queueCounts: async ({ queue, country }) => {
      await hub.publishToAll({
        type: ADMIN_QUEUE_COUNTS,
        data: { queue },
        permission: MODERATION_PERMISSION,
        scope: scope(queue, country),
      });
    },
  };
};

/**
 * No "media rejected" or "prompt removed" template exists until MOD-11 seeds them (TRX-059):
 * nothing is sent (GAP-MOD04-13, PLACEHOLDER). Swap this for an outbox sender then.
 */
export const noMemberNotice: MemberNotifier = () => Promise.resolve();

export const createModerationModule = ({
  database,
  config,
  appEnv,
  adminStream,
  storage,
  logger,
  registry = createQueueRegistry(),
  notify = noMemberNotice,
  historyMax,
}: {
  database: Database;
  config: Pick<RemoteConfigReader, 'getOr'>;
  appEnv: string;
  adminStream?: Pick<AdminStreamHub, 'publishToAll'>;
  storage?: Pick<ObjectStorage, 'presignDownload'>;
  logger: Logger;
  registry?: QueueRegistry;
  /** Tells the member; nothing until MOD-11's templates exist (GAP-MOD04-13). */
  notify?: MemberNotifier;
  /** `media.history_max` (P-1007). */
  historyMax?: () => number;
}): Moderation => {
  registerModerationQueues(registry);
  return createModeration({
    store: postgresModerationStore(database, {
      ...(storage ? { storage } : {}),
      ...(historyMax ? { historyMax } : {}),
      // P-0995: a preview link lives `storage.download_url_seconds` (migration 0281).
      linkSeconds: async () =>
        clampDownloadSeconds(
          await config.getOr('storage.download_url_seconds', DEFAULT_DOWNLOAD_URL_SECONDS),
        ),
    }),
    config: {
      claimTimeoutMinutes: () => config.getOr('cases.claim_timeout_minutes', 30),
      bulkDecideMax: () => config.getOr('media.bulk_decide_max', 50),
    },
    production: appEnv === 'production',
    ...(adminStream ? { events: moderationEvents(adminStream) } : {}),
    notify,
    warn: (message, fields) => logger.warn(message, fields),
  });
};

export { createModeration, type Moderation, type ModerationDeps } from './application/moderation';
export { planMediaDecision, planPromptDecision } from './domain/decisions';
export { mountModerationRoutes, type ModerationRoutesDeps } from './http/moderation-routes';
export {
  MEDIA_HISTORY_SETTINGS,
  mediaQueueCounts,
  postgresModerationStore,
} from './infrastructure/moderation-store';

// Public face of the module: other code imports from here, never from inner folders.
// MOD-18-API-02: `POST /v1/events` (plan §4.1, rules 1 to 10) and the erasure port for MOD-16.
import type { RedisClient } from 'bun';
import { withMemberTx, type Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { LiveNumber } from '../../platform/settings';
import { createEventIngest, type EventIngest } from './application/ingest';
import type { BatchLimit, BatchMaxSource } from './domain/ports';
import { createBatchLimit } from './infrastructure/batch-limit';
import { createPostgresEventStore } from './infrastructure/postgres-event-store';
import { createRedisSeenEvents } from './infrastructure/redis-seen-events';

export { createEventIngest, type EventIngest, type EventIngestDeps } from './application/ingest';
export {
  clampOccurredAt,
  dropCounts,
  oldestKept,
  RETENTION_MONTHS,
  screenEvents,
  type DropReason,
  type ScreenedEvent,
} from './domain/events';
export type {
  AnalyticsErasure,
  BatchLimit,
  BatchMaxSource,
  EventStore,
  MemberEventContext,
  SeenEvents,
} from './domain/ports';
export { BATCH_MAX_KEY, batchMax, createBatchLimit } from './infrastructure/batch-limit';
export { createPostgresAnalyticsErasure } from './infrastructure/postgres-erasure';
export { createPostgresEventStore } from './infrastructure/postgres-event-store';
export {
  createRedisSeenEvents,
  SEEN_TTL_SECONDS,
  seenKey,
} from './infrastructure/redis-seen-events';
export { mountEventRoutes, type EventRoutesDeps } from './http/routes';

export interface AnalyticsModuleDeps {
  database: Database;
  redis: RedisClient;
  logger: Logger;
  /** The remote-config reader; the batch maximum is `analytics.batch_max_events` (GAP-MOD18-18). */
  remoteConfig: BatchMaxSource;
  /** Replaces the remote-config limit (tests). */
  limit?: BatchLimit;
  /** The live `vendors.redis.command_timeout_ms` (P-1006); the store keeps its 250 ms floor. */
  redisTimeoutMs?: LiveNumber;
}

export const createAnalyticsModule = (deps: AnalyticsModuleDeps): { ingest: EventIngest } => ({
  ingest: createEventIngest({
    store: createPostgresEventStore(),
    seen: createRedisSeenEvents(deps.redis, deps.redisTimeoutMs),
    limit: deps.limit ?? createBatchLimit(deps.remoteConfig),
    inMemberTx: (memberId, fn) => withMemberTx(deps.database, memberId, fn),
    logger: deps.logger,
  }),
});

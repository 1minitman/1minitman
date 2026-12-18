import { withWorkerTx, type Database } from '@1minitman/db';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import type { Logger } from '../platform/logger';
import { defineJob } from '../platform/job';

// MOD-07-WRK-01 (P-0622, TRX-405): `feed.refill`, every minute (`worker_jobs.cron`, migration 0195;
// MOD-07 plan §4.2: "Deck under 15 candidates · Rebuilds feed:{user_id}:{tab} from the discovery
// query"). The deck (MOD-07-API-02) adds `<member>:<tab>:<dealbreakers 0|1>` to the Redis set
// `feed:refill` when a cached list falls under 15 unserved; each run pops a bounded batch, skips a
// member's tab rebuilt in the last minute, runs `discovery_candidates()` (0194, card-safe columns
// only) and writes the list the deck reads, for 15 minutes. The deal-breaker flag is the deck's,
// resolved from the member's entitlements when it queued the refill. Idempotent: a rerun rebuilds
// the same list from the same data. A request the job cannot read is dropped and counted.

export const FEED_REFILL_JOB = 'feed.refill';
export const FEED_REFILL_SET = 'feed:refill';
export const FEED_REFILL_BATCH = 200;
/** A member's tab rebuilt within this many seconds is skipped (coordinator, 17 Dec 2026). */
export const FEED_REFILL_RECENT_SECONDS = 60;
/** The deck's own figures (MOD-07 rule 13; `DECK_CACHE_SIZE`, `DECK_CACHE_TTL_SECONDS`). */
export const FEED_CACHE_SIZE = 50;
export const FEED_CACHE_TTL_SECONDS = 15 * 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TABS = new Set(['for_you', 'international']);

export const feedCacheKey = (memberId: string, tab: string) => `feed:${memberId}:${tab}`;
export const feedRefilledKey = (memberId: string, tab: string) =>
  `feed:refilled:${memberId}:${tab}`;

/** The Redis commands the job needs (Bun's `RedisClient` has them). */
export interface RefillRedis {
  send(command: string, args: string[]): Promise<unknown>;
  close(): void;
}

export interface RefillRequest {
  memberId: string;
  tab: string;
  dealbreakers: boolean;
}

/** `<member>:<tab>:<0|1>` as the deck writes it; null for anything else. */
export const parseRefillRequest = (value: unknown): RefillRequest | null => {
  if (typeof value !== 'string') return null;
  const [memberId, tab, flag, ...rest] = value.split(':');
  if (rest.length > 0 || !memberId || !UUID.test(memberId) || !tab || !TABS.has(tab)) return null;
  if (flag !== '0' && flag !== '1') return null;
  return { memberId, tab, dealbreakers: flag === '1' };
};

interface CandidateRow {
  [key: string]: unknown;
  user_id: string;
  spotlight: boolean;
  shared_specs: string[] | null;
  last_active: string;
  distance_band: string | null;
}

/** The deck's cached shape (`DeckCandidate`), in the query's order. */
const candidatesOf = async (database: Database, request: RefillRequest) =>
  withWorkerTx(database, async (tx) =>
    [
      ...(await tx.execute<CandidateRow>(sql`
        SELECT user_id::text AS user_id, spotlight, shared_specs, last_active, distance_band
          FROM discovery_candidates(${request.memberId}::uuid, ${request.tab}, ${FEED_CACHE_SIZE},
                                    ${request.dealbreakers})
         ORDER BY rank`)),
    ].map((row) => ({
      userId: row.user_id,
      spotlight: row.spotlight,
      sharedSpecs: row.shared_specs ?? [],
      lastActive: row.last_active,
      distanceBand: row.distance_band,
    })),
  );

export interface RefillOutcome {
  rebuilt: number;
  recent: number;
  dropped: number;
}

export const refillFeeds = async (
  database: Database,
  redis: RefillRedis,
  options: { batchSize?: number; logger?: Logger; signal?: AbortSignal } = {},
): Promise<RefillOutcome> => {
  const outcome: RefillOutcome = { rebuilt: 0, recent: 0, dropped: 0 };
  const popped = await redis.send('SPOP', [
    FEED_REFILL_SET,
    String(options.batchSize ?? FEED_REFILL_BATCH),
  ]);
  const values = Array.isArray(popped) ? popped : popped === null ? [] : [popped];
  for (const value of values) {
    if (options.signal?.aborted) {
      // Not done this run: back in the set for the next one.
      await redis.send('SADD', [FEED_REFILL_SET, String(value)]);
      continue;
    }
    const request = parseRefillRequest(value);
    if (!request) {
      outcome.dropped += 1;
      continue;
    }
    // One rebuild a minute per member's tab: the marker is taken before the work.
    const fresh = await redis.send('SET', [
      feedRefilledKey(request.memberId, request.tab),
      '1',
      'EX',
      String(FEED_REFILL_RECENT_SECONDS),
      'NX',
    ]);
    if (fresh === null) {
      outcome.recent += 1;
      continue;
    }
    try {
      const candidates = await candidatesOf(database, request);
      await redis.send('SET', [
        feedCacheKey(request.memberId, request.tab),
        JSON.stringify(candidates),
        'EX',
        String(FEED_CACHE_TTL_SECONDS),
      ]);
      outcome.rebuilt += 1;
    } catch (error) {
      // A member who is gone or a query that failed: the deck rebuilds inline when it must.
      outcome.dropped += 1;
      options.logger?.warn('feed refill failed', {
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
  return outcome;
};

/** From `REDIS_URL`, or null without it (local runs): the job then has nothing to read. */
export const refillRedisFromEnv = (
  env: Record<string, string | undefined>,
  connect: (url: string) => RefillRedis = (url) => new RedisClient(url),
): RefillRedis | null => {
  const url = env.REDIS_URL?.trim();
  return url ? connect(url) : null;
};

export const createFeedRefill = (deps: { redis: () => RefillRedis | null; batchSize?: number }) =>
  defineJob({
    name: FEED_REFILL_JOB,
    async handle(_payload, { database, logger, signal }) {
      const redis = deps.redis();
      if (!redis) {
        logger.info('feed refill skipped: no Redis');
        return;
      }
      try {
        const outcome = await refillFeeds(database, redis, {
          logger,
          ...(signal ? { signal } : {}),
          ...(deps.batchSize ? { batchSize: deps.batchSize } : {}),
        });
        logger.info('feed refill run', { ...outcome });
      } finally {
        redis.close();
      }
    },
  });

export const feedRefill = createFeedRefill({ redis: () => refillRedisFromEnv(process.env) });

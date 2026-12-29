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
//
// P-1183 (TRX-957): the deck queues earlier (a page leaving under two pages, or a list older than
// rule 13's 15 minutes) and adds the member's local day to the request. The list is written as the
// deck reads it, `v2:<stamp>:<day>:<built ms>:<JSON>` under a new stamp, and kept for a day: the
// deck serves it only on that local day, and its own remainder never replaces this list
// (apps/api/src/modules/discovery/infrastructure/redis-deck.ts). A request from before P-1183 (no
// day) is dropped: the deck builds that list itself on the next page.
//
// P-1183 (coordinator ruling, 28 Dec 2026): one run keeps popping until the set is empty or
// FEED_REFILL_BUDGET_MS is used, FEED_REFILL_CONCURRENCY requests at a time (the refills share the
// database's CPU with the deck). Before storing, a list drops the members already in the day's
// served set (`feed:served:{member}:{day}`, one SMISMEMBER); if that read fails, or every member is
// already served (the deck then answers `seen_all_today`), the list is stored as built.

export const FEED_REFILL_JOB = 'feed.refill';
export const FEED_REFILL_SET = 'feed:refill';
export const FEED_REFILL_BATCH = 200;
/** A member's tab rebuilt within this many seconds is skipped (coordinator, 17 Dec 2026). */
export const FEED_REFILL_RECENT_SECONDS = 60;
/** The deck's own figures (MOD-07 rule 13; `DECK_CACHE_SIZE`, `DECK_CACHE_TTL_SECONDS`). */
export const FEED_CACHE_SIZE = 50;
export const FEED_CACHE_TTL_SECONDS = 24 * 60 * 60;
/** One run's time budget: pops stop after it, inside the minute between runs (P-1183). */
export const FEED_REFILL_BUDGET_MS = 45_000;
/** Requests rebuilt at once within a run (P-1183). */
export const FEED_REFILL_CONCURRENCY = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TABS = new Set(['for_you', 'international']);

export const feedCacheKey = (memberId: string, tab: string) => `feed:${memberId}:${tab}`;
export const feedRefilledKey = (memberId: string, tab: string) =>
  `feed:refilled:${memberId}:${tab}`;
/** The deck's served set for the day (`redis-served-set.ts` in the API's discovery module). */
export const feedServedKey = (memberId: string, day: string) => `feed:served:${memberId}:${day}`;

/** The Redis commands the job needs (Bun's `RedisClient` has them). */
export interface RefillRedis {
  send(command: string, args: string[]): Promise<unknown>;
  close(): void;
}

export interface RefillRequest {
  memberId: string;
  tab: string;
  dealbreakers: boolean;
  /** The member's local day the list is for (P-1183). */
  day: string;
}

/** `<member>:<tab>:<0|1>:<YYYY-MM-DD>` as the deck writes it; null for anything else. */
export const parseRefillRequest = (value: unknown): RefillRequest | null => {
  if (typeof value !== 'string') return null;
  const [memberId, tab, flag, day, ...rest] = value.split(':');
  if (rest.length > 0 || !memberId || !UUID.test(memberId) || !tab || !TABS.has(tab)) return null;
  if (flag !== '0' && flag !== '1') return null;
  if (!day || !DAY.test(day)) return null;
  return { memberId, tab, dealbreakers: flag === '1', day };
};

/** The deck's stored form (P-1183): a new stamp, the day and build time, then the list. */
export const encodeFeedList = (
  candidates: readonly unknown[],
  day: string,
  builtAt: number,
  stamp: string = crypto.randomUUID(),
): string => `v2:${stamp}:${day}:${builtAt}:${JSON.stringify(candidates)}`;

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

/** Runs `work` over `items`, at most `lanes` at a time, in order of start. */
export const inLanes = async <T>(
  items: readonly T[],
  lanes: number,
  work: (item: T) => Promise<void>,
): Promise<void> => {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(lanes, items.length)) }, lane));
};

/** The list without the members already served today; as built when the set cannot be read. */
const unservedOf = async (
  redis: RefillRedis,
  request: RefillRequest,
  candidates: readonly { userId: string }[],
  logger?: Logger,
) => {
  if (candidates.length === 0) return candidates;
  try {
    const flags = await redis.send('SMISMEMBER', [
      feedServedKey(request.memberId, request.day),
      ...candidates.map((candidate) => candidate.userId),
    ]);
    if (!Array.isArray(flags) || flags.length !== candidates.length) return candidates;
    const kept = candidates.filter((_, index) => Number(flags[index]) !== 1);
    // All served: kept whole, so the deck still tells the member they have seen everyone today.
    return kept.length > 0 ? kept : candidates;
  } catch (error) {
    logger?.warn('feed refill: served set unavailable, list stored as built', {
      error: error instanceof Error ? error.message : 'unknown',
    });
    return candidates;
  }
};

const refillOne = async (
  database: Database,
  redis: RefillRedis,
  value: unknown,
  outcome: RefillOutcome,
  logger?: Logger,
) => {
  const request = parseRefillRequest(value);
  if (!request) {
    outcome.dropped += 1;
    return;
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
    return;
  }
  try {
    const candidates = await unservedOf(
      redis,
      request,
      await candidatesOf(database, request),
      logger,
    );
    await redis.send('SET', [
      feedCacheKey(request.memberId, request.tab),
      encodeFeedList(candidates, request.day, Date.now()),
      'EX',
      String(FEED_CACHE_TTL_SECONDS),
    ]);
    outcome.rebuilt += 1;
  } catch (error) {
    // A member who is gone or a query that failed: the deck rebuilds inline when it must.
    outcome.dropped += 1;
    logger?.warn('feed refill failed', {
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
};

export const refillFeeds = async (
  database: Database,
  redis: RefillRedis,
  options: {
    batchSize?: number;
    budgetMs?: number;
    concurrency?: number;
    now?: () => number;
    logger?: Logger;
    signal?: AbortSignal;
  } = {},
): Promise<RefillOutcome> => {
  const outcome: RefillOutcome = { rebuilt: 0, recent: 0, dropped: 0 };
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? FEED_REFILL_BUDGET_MS);
  const stopped = () => options.signal?.aborted === true || now() >= deadline;
  while (!stopped()) {
    const popped = await redis.send('SPOP', [
      FEED_REFILL_SET,
      String(options.batchSize ?? FEED_REFILL_BATCH),
    ]);
    const values = Array.isArray(popped) ? popped : popped === null ? [] : [popped];
    if (values.length === 0) break;
    await inLanes(values, options.concurrency ?? FEED_REFILL_CONCURRENCY, async (value) => {
      if (stopped()) {
        // Not done this run: back in the set for the next one.
        await redis.send('SADD', [FEED_REFILL_SET, String(value)]);
        return;
      }
      await refillOne(database, redis, value, outcome, options.logger);
    });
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
      const started = Date.now();
      try {
        const outcome = await refillFeeds(database, redis, {
          logger,
          ...(signal ? { signal } : {}),
          ...(deps.batchSize ? { batchSize: deps.batchSize } : {}),
        });
        logger.info('feed refill run', { ...outcome, ms: Date.now() - started });
      } finally {
        redis.close();
      }
    },
  });

export const feedRefill = createFeedRefill({ redis: () => refillRedisFromEnv(process.env) });

import { withMemberTx, type Database } from '@1minitman/db';
import type { EntitlementResolver } from '@1minitman/entitlements';
import type { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import type {
  CandidateSource,
  EntitlementCheck,
  QuotaPort,
  RefillQueue,
} from '../application/deck-ports';
import { capPayload, type SpecQuota, type SpecViewLedger } from '../application/spec-quota';
import type { LastActive } from '../domain/deck';
import { memberLocalDay } from './member-local-day';
import { servedKey } from './redis-served-set';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';
import { liveValue, type LiveNumber } from '../../../platform/settings/live-settings';

// The deck's adapters (MOD-07-API-02 part b, P-0621; TRX-404): the discovery query, the viewer's
// entitlements and the quota port over the merged spec quota (MOD-07-API-03).

const entitled = async (entitlements: EntitlementResolver, memberId: string, key: string) => {
  const resolved = await entitlements.resolve(memberId);
  const values: Record<string, unknown> = resolved?.entitlements ?? {};
  return values[key] === true;
};

/**
 * `discovery.international` (Gold) for the international tab; deal-breakers apply with
 * `profile.premium_sections` (Premium+), the same entitlement that lets a member save them.
 */
export const resolverDeckEntitlements = (
  entitlements: EntitlementResolver,
): EntitlementCheck & { dealbreakers(memberId: string): Promise<boolean> } => ({
  international: (memberId) => entitled(entitlements, memberId, 'discovery.international'),
  dealbreakers: (memberId) => entitled(entitlements, memberId, 'profile.premium_sections'),
});

type CandidateRow = {
  user_id: string;
  spotlight: boolean;
  shared_specs: string[] | null;
  last_active: LastActive;
  distance_band: string | null;
};

/**
 * Rule 12's candidates from `discovery_candidates()` (migration 0194), in the viewer's member
 * transaction, already in rule 13's order. Only card-safe columns come back.
 */
export const postgresCandidateSource = (
  database: Database,
  entitlements: { dealbreakers(memberId: string): Promise<boolean> },
): CandidateSource => ({
  async candidates(viewerId, tab, limit) {
    const dealbreakers = await entitlements.dealbreakers(viewerId);
    const rows = await withMemberTx(database, viewerId, (tx) =>
      tx.execute<CandidateRow>(sql`
        SELECT user_id::text AS user_id, spotlight, shared_specs, last_active, distance_band
          FROM discovery_candidates(${viewerId}::uuid, ${tab}, ${limit}, ${dealbreakers})
         ORDER BY rank`),
    );
    return [...rows].map((row) => ({
      userId: row.user_id,
      spotlight: row.spotlight,
      sharedSpecs: row.shared_specs ?? [],
      lastActive: row.last_active,
      distanceBand: row.distance_band,
    }));
  },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const within = async <T>(work: Promise<T>, timeoutMs: LiveNumber, what: string): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export interface QuotaPortDeps {
  database: Database;
  quota: SpecQuota;
  /** The role read of the spec ledger (one definition of a readable member role). */
  ledger: Pick<SpecViewLedger, 'role'>;
  redis: Pick<RedisClient, 'send'>;
  /** `prefix` is for tests on the shared development Redis; production uses none. */
  prefix?: string;
  timeoutMs?: LiveNumber;
}

/**
 * The deck's quota port. `remaining` is the spec quota's. `outstanding` counts the cards in today's
 * served set (`feed:served:{user_id}:{local_day}`) the member has not reacted to this local day:
 * a reaction row's `created_at` is set on every reaction, so a reaction today is one whose
 * `created_at` falls in the member's local day (as the spec ledger counts a first reaction).
 * `capProblem` is the reaction route's own 402 body (`capPayload`, by the member's role).
 */
export const specQuotaPort = (deps: QuotaPortDeps): QuotaPort => ({
  remaining: (memberId, localDay) => deps.quota.remaining(memberId, localDay),
  async outstanding(memberId, localDay) {
    const served: unknown = await within(
      deps.redis.send('SMEMBERS', [(deps.prefix ?? '') + servedKey(memberId, localDay)]),
      deps.timeoutMs ?? defaultRedisCommandTimeout,
      'served set',
    );
    // Only UUIDs reach the array literal; the set holds nothing else.
    const ids = Array.isArray(served)
      ? served.filter((id): id is string => typeof id === 'string' && UUID.test(id))
      : [];
    if (ids.length === 0) return 0;
    return withMemberTx(deps.database, memberId, async (tx) => {
      const rows = await tx.execute<{ at: string }>(sql`
        SELECT to_json(created_at) #>> '{}' AS at FROM reactions
         WHERE actor_id = ${memberId}::uuid
           AND target_id = ANY(${`{${ids.join(',')}}`}::uuid[])`);
      let reactedToday = 0;
      for (const row of rows) {
        if ((await memberLocalDay(tx, memberId, new Date(row.at))) === localDay) reactedToday += 1;
      }
      return Math.max(ids.length - reactedToday, 0);
    });
  },
  async capProblem(memberId, used, limit) {
    const role = await withMemberTx(deps.database, memberId, (tx) =>
      deps.ledger.role(tx, memberId),
    );
    return { ...capPayload({ role, used, limit }) };
  },
});

/** The worker's queue key (apps/worker/src/jobs/feed-refill.ts reads the same set and format). */
export const FEED_REFILL_SET = 'feed:refill';

/**
 * `feed.refill`'s queue: `SADD feed:refill <member>:<tab>:<0|1>:<local day>`, the flag being the
 * member's deal-breaker entitlement now (the worker has no entitlement resolver, and the list it
 * builds is for this member's next minute), the day the one the list is for (P-1183: the worker
 * stamps it on the list). A set, so a member's tab waits once however often it is asked.
 */
export const redisRefillQueue = (deps: {
  redis: Pick<RedisClient, 'send'>;
  entitlements: { dealbreakers(memberId: string): Promise<boolean> };
  /** `prefix` is for tests on the shared development Redis; production uses none. */
  prefix?: string;
  timeoutMs?: LiveNumber;
}): RefillQueue => ({
  async request(memberId, tab, localDay) {
    const flag = (await deps.entitlements.dealbreakers(memberId)) ? '1' : '0';
    await within(
      deps.redis.send('SADD', [
        (deps.prefix ?? '') + FEED_REFILL_SET,
        `${memberId}:${tab}:${flag}:${localDay}`,
      ]),
      deps.timeoutMs ?? defaultRedisCommandTimeout,
      'refill queue',
    );
  },
});

import { LAST_ACTIVE_BUCKETS, type DeckCandidate } from '../domain/deck';
import type { DeckCache, DeckTab, PresenceReader } from '../application/deck-ports';
import { isActiveNow } from '../application/presence';
import type { Presence } from '../domain/status';
import { flooredTimeout } from '../../../platform/redis-timeouts';
import type { LiveNumber } from '../../../platform/settings';
import { isUnknownCommand, type OnUnsupportedCommand } from './redis-unknown-command';

// Redis side of the deck (MOD-07-API-02; [DD §14]): `feed:{user_id}:{tab}` holds the ranked
// candidates for 15 minutes; `presence:{user_id}` (MOD-00's transport, 120 s) says who is present.

export const DECK_CACHE_TTL_SECONDS = 15 * 60;
export const DECK_REDIS_TIMEOUT_MS = 300;

export const deckCacheKey = (memberId: string, tab: DeckTab) => `feed:${memberId}:${tab}`;
/** `feed.refill`'s own marker (apps/worker/src/jobs/feed-refill.ts): a rebuild in the last minute. */
export const deckRebuiltKey = (memberId: string, tab: DeckTab) =>
  `feed:refilled:${memberId}:${tab}`;
/** The worker's `FEED_REFILL_RECENT_SECONDS`: one rebuild a minute per member's tab. */
export const DECK_REBUILT_SECONDS = 60;
/** Every tab a list may be cached for. */
const DECK_TABS: readonly DeckTab[] = ['for_you', 'nearby', 'new', 'international'];
export const presenceKey = (memberId: string) => `presence:${memberId}`;

/** The part of Bun's `RedisClient` this needs. */
export interface DeckRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  exists(key: string): Promise<boolean | number>;
}

// P-1006, TRX-782: the timeout may be the live `vendors.redis.command_timeout_ms`, read at each
// command. This site's own 300 ms stays a floor (coordinator ruling Q2(ii)): the shared key can
// lower it no further.
const timed = async <T>(work: Promise<T>, timeoutMs: LiveNumber): Promise<T> => {
  const ms = flooredTimeout(timeoutMs, DECK_REDIS_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('deck cache timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const isCandidate = (value: unknown): value is DeckCandidate => {
  const c = value as Partial<DeckCandidate> | null;
  return (
    !!c &&
    typeof c.userId === 'string' &&
    typeof c.spotlight === 'boolean' &&
    Array.isArray(c.sharedSpecs) &&
    c.sharedSpecs.every((key) => typeof key === 'string') &&
    (LAST_ACTIVE_BUCKETS as readonly unknown[]).includes(c.lastActive) &&
    (c.distanceBand === null || typeof c.distanceBand === 'string')
  );
};

/**
 * A list that does not parse is treated as absent: the deck is rebuilt, never served from junk (a
 * list cached before P-0621, with timestamps and kilometres, is rebuilt so).
 */
export const redisDeckCache = (
  redis: DeckRedis,
  timeoutMs: LiveNumber = DECK_REDIS_TIMEOUT_MS,
): DeckCache => ({
  async get(memberId, tab) {
    const raw = await timed(redis.get(deckCacheKey(memberId, tab)), timeoutMs);
    if (!raw) return null;
    try {
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) && value.every(isCandidate) ? value : null;
    } catch {
      return null;
    }
  },
  async set(memberId, tab, candidates) {
    await timed(
      redis.set(
        deckCacheKey(memberId, tab),
        JSON.stringify(candidates),
        'EX',
        DECK_CACHE_TTL_SECONDS,
      ),
      timeoutMs,
    );
  },
  async rebuiltRecently(memberId, tab) {
    try {
      return Boolean(await timed(redis.exists(deckRebuiltKey(memberId, tab)), timeoutMs));
    } catch {
      // Unreadable: rebuilt as before.
      return false;
    }
  },
  async markRebuilt(memberId, tab) {
    try {
      await timed(
        redis.set(deckRebuiltKey(memberId, tab), '1', 'EX', DECK_REBUILT_SECONDS),
        timeoutMs,
      );
    } catch {
      // A marker not written only allows one more rebuild.
    }
  },
});

/**
 * P-1155: drops the member's cached lists and rebuild markers on every tab, after a save that
 * changes what their deck holds (preferences, location, international countries), so the next page
 * is built from the saved values. Never throws: a Redis failure is reported to `onError` and the
 * save stands.
 */
export const redisDeckInvalidation =
  (
    redis: { send(command: string, args: string[]): Promise<unknown> },
    options: { timeoutMs?: LiveNumber; onError?: (error: unknown) => void } = {},
  ) =>
  async (memberId: string): Promise<void> => {
    try {
      await timed(
        redis.send(
          'DEL',
          DECK_TABS.flatMap((tab) => [deckCacheKey(memberId, tab), deckRebuiltKey(memberId, tab)]),
        ),
        options.timeoutMs ?? DECK_REDIS_TIMEOUT_MS,
      );
    } catch (error) {
      options.onError?.(error);
    }
  };

/**
 * Present when `presence:{user_id}` holds `online` (TRX-238's `isActiveNow`: never `away` or `dnd`).
 * P-0618: it read only whether the key existed, so away and do-not-disturb members showed as active
 * on the deck's cards and the match views. A Redis failure shows nobody as present.
 *
 * P-1156: with `send`, every id is read in one MGET. A server that refuses MGET as unknown is
 * reported once through `onUnsupported`, and the reader then sends one GET per id for the life of
 * the process; any other MGET failure shows nobody as present.
 */
export const redisPresence = (
  redis: DeckRedis & { send?(command: string, args: string[]): Promise<unknown> },
  timeoutMs: LiveNumber = DECK_REDIS_TIMEOUT_MS,
  onUnsupported?: OnUnsupportedCommand,
): PresenceReader => {
  let batchUnsupported = false;
  const eachOf = async (ids: readonly string[]) => {
    const present = new Set<string>();
    for (const id of ids) {
      try {
        const value = await timed(redis.get(presenceKey(id)), timeoutMs);
        if (isActiveNow(value as Presence | null)) present.add(id);
      } catch {
        // Presence is a nicety on a card: missing it never fails the deck.
      }
    }
    return present;
  };
  return {
    async present(ids) {
      if (ids.length === 0) return new Set<string>();
      if (!redis.send || batchUnsupported) return eachOf(ids);
      let values: unknown;
      try {
        values = await timed(redis.send('MGET', ids.map(presenceKey)), timeoutMs);
      } catch (error) {
        if (!isUnknownCommand(error)) return new Set<string>();
        batchUnsupported = true;
        onUnsupported?.('MGET', error);
        return eachOf(ids);
      }
      const present = new Set<string>();
      if (!Array.isArray(values) || values.length !== ids.length) return present;
      ids.forEach((id, i) => {
        if (isActiveNow(values[i] as Presence | null)) present.add(id);
      });
      return present;
    },
  };
};

import type { RedisClient } from 'bun';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type { QuotaCache, QuotaSnapshot } from '../application/spec-quota';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// `quota:specs:{member_id}:{local_day}` [DD §14] (MOD-07 plan §3.1): the fast path of the
// spec-view quota (MOD-07-API-03, P-0429). A hash `{used, limit}` (`limit` is `none` for no daily
// limit) mirroring `usage_counters`; never the authority. It expires at the end of the local day
// plus 24 hours (§3.1 "to local midnight + 24 h"): the key carries no zone, so the end used is
// the latest any zone's day can end (UTC−12, 12:00 UTC the next day). Writes go through one
// script that never lowers `used`, since writes after commit can arrive out of order. Every
// command has a timeout (1MM-STD-16 §6); a timeout rejects and the caller falls back to the
// database.

export const QUOTA_TIMEOUT_MS = 100;
const NO_LIMIT = 'none';

export const quotaKey = (memberId: string, localDay: string) =>
  `quota:specs:${memberId}:${localDay}`;

/** Unix seconds: the latest end of `localDay` in any zone, plus 24 hours. */
export const quotaExpiresAt = (localDay: string): number =>
  Date.parse(`${localDay}T00:00:00.000Z`) / 1000 + 24 * 3600 + 12 * 3600 + 24 * 3600;

/** KEYS[1] the key; ARGV used, limit, expire-at. Sets the hash unless it would lower `used`. */
export const PUT_SCRIPT = `
local cur = tonumber(redis.call('HGET', KEYS[1], 'used'))
if cur == nil or tonumber(ARGV[1]) >= cur then
  redis.call('HSET', KEYS[1], 'used', ARGV[1], 'limit', ARGV[2])
end
redis.call('EXPIREAT', KEYS[1], ARGV[3])
return 1`;

// P-1006, TRX-782: the timeout may be the live `vendors.redis.command_timeout_ms`, read at each command.
const within = async <T>(work: Promise<T>, timeoutMs: LiveNumber): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('quota cache timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const count = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

/** `prefix` is for tests on the shared development Redis; production uses none. */
export const redisQuotaCache = (
  redis: Pick<RedisClient, 'send'>,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
  prefix = '',
): QuotaCache => ({
  async get(memberId, localDay) {
    const answer: unknown = await within(
      redis.send('HMGET', [prefix + quotaKey(memberId, localDay), 'used', 'limit']),
      timeoutMs,
    );
    const [rawUsed, rawLimit] = Array.isArray(answer) ? (answer as unknown[]) : [];
    const used = count(rawUsed);
    if (used === null) return null;
    if (rawLimit === NO_LIMIT) return { used, limit: null };
    const limit = count(rawLimit);
    // Anything unreadable is a miss: the database answers and the key is rewritten.
    return limit === null ? null : ({ used, limit } satisfies QuotaSnapshot);
  },
  async put(memberId, localDay, { used, limit }) {
    await within(
      redis.send('EVAL', [
        PUT_SCRIPT,
        '1',
        prefix + quotaKey(memberId, localDay),
        String(used),
        limit === null ? NO_LIMIT : String(limit),
        String(quotaExpiresAt(localDay)),
      ]),
      timeoutMs,
    );
  },
});

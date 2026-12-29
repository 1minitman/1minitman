import type { RedisClient } from 'bun';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import type { FlagRow } from '../domain/flags';
import type { ConfigCache } from '../domain/ports';
import type { RemoteConfigRow } from '../domain/remote-config';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

/** The cache keys of [1MM-STD-12 §7.2]: one hash each, field = config or flag key. */
export const REMOTE_CONFIG_CACHE_KEY = 'cfg:remote';
export const FLAGS_CACHE_KEY = 'cfg:flags';

/** `cfg:*` life [1MM-STD-12 §7.2]: a change reaches every instance within 60 s (MOD-02 rule 3). */
export const CONFIG_CACHE_TTL_SECONDS = 60;

/**
 * Coded default for each cache command. 1MM-STD-16 section 6: every Redis command has a timeout.
 * The value is a **Recommendation** to move into `remote_config` with the other timeouts
 * (GAP-STD16-02), the same as the session denylist's and the rate limiter's.
 * P-1006 (TRX-782): main.ts passes the live `vendors.redis.command_timeout_ms` (migration 0297),
 * read at each command; this stays the coded default.
 */
// No loop: the live settings read `remote_config` with their own SQL query (remote-config-read.ts),
// never through this cache, so this cache's timeout never depends on itself.
export const CONFIG_CACHE_TIMEOUT_MS = 100;

// Replace the whole hash and set its life in one step, so another instance never reads half a
// snapshot (a missing field would read as "not set").
const REPLACE = `
redis.call('DEL', KEYS[1])
for i = 2, #ARGV, 2 do redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1]) end
if #ARGV > 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return 1
`;

const withTimeout = async <T>(work: Promise<T>, timeoutMs: LiveNumber): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`config cache timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const createRedisConfigCache = (
  redis: Pick<RedisClient, 'send'>,
  {
    ttlSeconds = CONFIG_CACHE_TTL_SECONDS,
    timeoutMs = defaultRedisCommandTimeout,
    remoteKey = REMOTE_CONFIG_CACHE_KEY,
    flagsKey = FLAGS_CACHE_KEY,
  }: { ttlSeconds?: number; timeoutMs?: LiveNumber; remoteKey?: string; flagsKey?: string } = {},
): ConfigCache => {
  const read = async <T>(key: string): Promise<T[] | null> => {
    const reply = (await withTimeout(redis.send('HGETALL', [key]), timeoutMs)) as
      Record<string, string> | string[] | null;
    const values = Array.isArray(reply)
      ? reply.filter((_, i) => i % 2 === 1)
      : Object.values(reply ?? {});
    return values.length === 0 ? null : values.map((value) => JSON.parse(value) as T);
  };
  const write = async <T extends { key: string }>(key: string, rows: readonly T[]) => {
    const pairs = rows.flatMap((row) => [row.key, JSON.stringify(row)]);
    await withTimeout(
      redis.send('EVAL', [REPLACE, '1', key, String(ttlSeconds), ...pairs]),
      timeoutMs,
    );
  };
  return {
    readRemoteConfig: () => read<RemoteConfigRow>(remoteKey),
    writeRemoteConfig: (rows) => write(remoteKey, rows),
    readFlags: () => read<FlagRow>(flagsKey),
    writeFlags: (rows) => write(flagsKey, rows),
  };
};

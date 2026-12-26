import { liveValue, type LiveNumber } from '../settings/live-settings';

/**
 * Coded default for every Redis command of the realtime layer. 1MM-STD-16 section 6: every Redis
 * command has a timeout; the value matches the session denylist and the rate limiter. A
 * **Recommendation** to move into `remote_config` with the other timeouts (GAP-STD16-02).
 * P-1006 (TRX-782): main.ts passes the live `vendors.redis.command_timeout_ms` (migration 0297),
 * read at each command; this stays the coded default.
 */
export const REALTIME_REDIS_TIMEOUT_MS = 100;

/**
 * Rejects when `work` has not settled within the timeout (the Redis client queues while
 * reconnecting). A getter (a live setting, P-1006) is read here, once per command.
 */
export const withTimeout = async <T>(
  work: Promise<T>,
  timeoutMs: LiveNumber,
  what: string,
): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

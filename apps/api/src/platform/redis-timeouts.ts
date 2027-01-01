import { idleAllowanceMs } from '@1minitman/db';
import type { LiveNumber } from './settings/live-settings';

/**
 * The Redis timeouts as `remote_config` keys (P-1006, TRX-782, migration 0297; GAP-STD16-02),
 * read through the live settings. `command_timeout_ms` bounds the request-path Redis commands;
 * `publish_timeout_ms` the Redis publishes (signals). Each fallback is the value coded before.
 * The three slower sites (seen events 250, deck 300, pending phones 500) keep their own values as
 * floors (coordinator ruling Q2(ii)): an admin can lower the key, never those sites below them.
 */
export const REDIS_SETTINGS = {
  'vendors.redis.command_timeout_ms': { fallback: 100, min: 20, max: 5000 },
  'vendors.redis.publish_timeout_ms': { fallback: 1000, min: 100, max: 10000 },
} as const;

/**
 * A slower site's timeout (P-1006, TRX-782): the live key, but never below the site's own coded
 * value (coordinator ruling Q2(ii)). A fixed number a caller passes (a test) is used as given.
 */
export const flooredTimeout = (timeoutMs: LiveNumber, floorMs: number): number =>
  typeof timeoutMs === 'function' ? Math.max(timeoutMs(), floorMs) : timeoutMs;

/**
 * P-1223 (TRX-997): the one coded default of a request-path Redis command's timeout: the key's
 * fallback. In the running API main.ts passes the live key to every Redis adapter, so this default
 * is never read there; it is what an adapter built without the key falls back to (tools, and the
 * tests that build modules directly). The API's test process (`test-preload.ts`) raises it to
 * `TEST_REDIS_COMMAND_TIMEOUT_MS`, so a loaded machine's slow Redis reply no longer fails closed in
 * a test about something else (the password change's deny list, `otp.send.email`'s limiter, the
 * limiter's own sliding-window test). Tests of timeout and fail-closed behaviour pass their own
 * small timeout and a stalled Redis. Only `test-preload.ts` may call the setter: a source scan
 * holds it to that (`redis-command-timeout.test.ts`).
 */
export const REDIS_COMMAND_TIMEOUT_MS = REDIS_SETTINGS['vendors.redis.command_timeout_ms'].fallback;

/** The API test process's fallback (P-1223): generous, so load never decides a test. */
export const TEST_REDIS_COMMAND_TIMEOUT_MS = 2_000;

let fallbackMs: number = REDIS_COMMAND_TIMEOUT_MS;

/** The default every Redis adapter takes: a getter, read at each command like the key itself. */
export const defaultRedisCommandTimeout = (): number => fallbackMs;

/** For `test-preload.ts` only (see above). */
export const setRedisCommandTimeoutFallback = (ms: number): void => {
  if (!Number.isInteger(ms) || ms < 1) {
    throw new Error(`a Redis command timeout must be a positive integer, got ${ms}`);
  }
  fallbackMs = ms;
};

/**
 * The idle allowance (`allowIdle`, P-1390) for a transaction that makes `commands` Redis commands
 * one after another inside it (the session deny list writes one per session): the command key's
 * upper bound each, so an admin raising the timeout never ends the transaction first.
 */
export const denyListIdleMs = (commands: number): number =>
  idleAllowanceMs(REDIS_SETTINGS['vendors.redis.command_timeout_ms'].max, commands);

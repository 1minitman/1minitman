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

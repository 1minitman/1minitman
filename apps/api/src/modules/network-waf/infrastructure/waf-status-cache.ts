import type { RedisClient } from 'bun';
import { withTimeout } from '../../../platform/realtime/timeout';
import type { LiveNumber } from '../../../platform/settings/live-settings';
import type { StoredWafStatus, WafStatusCache } from '../application/ports';

/** TRX-053 (GAP-MOD17-03): the last WAF status Cloudflare gave; no expiry, overwritten on each read. */
export const WAF_STATUS_KEY = 'edge:waf:status';

/**
 * The last known status in Redis (P-1120), each command bounded by the request-path timeout
 * (1MM-STD-16 §6). A value that does not parse reads as nothing known.
 */
export const redisWafStatusCache = (
  redis: Pick<RedisClient, 'get' | 'set'>,
  timeoutMs: LiveNumber,
): WafStatusCache => ({
  async get() {
    const text = await withTimeout(redis.get(WAF_STATUS_KEY), timeoutMs, 'waf status read');
    if (!text) return null;
    try {
      const value = JSON.parse(text) as StoredWafStatus;
      return typeof value?.fetched_at === 'string' && typeof value.snapshot === 'object'
        ? value
        : null;
    } catch {
      return null;
    }
  },
  async set(value) {
    await withTimeout(
      redis.set(WAF_STATUS_KEY, JSON.stringify(value)),
      timeoutMs,
      'waf status write',
    );
  },
});

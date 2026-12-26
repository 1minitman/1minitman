import { entitlementCacheKey } from './resolver';

/*
 * After an entitlement change commits (MOD-10 plan section 4.2; rule 4; P-0507): the member's
 * cached record `ent:{user_id}` is deleted first, so a client that refetches on the event never
 * reads the old one, then `entitlements.changed` is published on `ch:user:{user_id}`, the channel
 * every API instance relays to that member's sockets alone. The frame carries no data: no role, no
 * plan, nothing another reader could learn from; the member refetches `GET /v1/me/entitlements`.
 * Run it after the commit, never inside the transaction. A failure is reported and swallowed: the
 * change stands, and the record rebuilds on its next read (10 minutes at most) [DD §14].
 */

/** The member event after a role or entitlement change [TR §8.3]. */
export const ENTITLEMENTS_CHANGED_EVENT = 'entitlements.changed';

/** The frame as the gateway relays it (a valid `ServerFrame`, data empty). */
export const ENTITLEMENTS_CHANGED_FRAME = JSON.stringify({
  type: ENTITLEMENTS_CHANGED_EVENT,
  data: {},
});

/** The member's own channel (the API's `userChannel`). */
export const entitlementChannel = (memberId: string) => `ch:user:${memberId}`;

/** The part of a Redis client the signal needs (Bun's `RedisClient` has both). */
export interface EntitlementSignalRedis {
  del(key: string): Promise<unknown>;
  publish(channel: string, message: string): Promise<unknown>;
}

/**
 * Every Redis command here has a timeout (1MM-STD-16 section 6). The coded default; the caller
 * may supply the live `vendors.redis.publish_timeout_ms` as a getter (P-1006, TRX-782), read on
 * each signal. This package reads no settings itself.
 */
export const ENTITLEMENT_SIGNAL_TIMEOUT_MS = 1_000;

export interface EntitlementSignal {
  /** Clears the member's cached record, then tells their sockets. Never rejects. */
  changed(memberId: string): Promise<void>;
}

const withTimeout = async <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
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

export const createEntitlementSignal = (deps: {
  redis: EntitlementSignalRedis;
  onError?: (memberId: string, error: unknown) => void;
  timeoutMs?: number | (() => number);
}): EntitlementSignal => ({
  async changed(memberId) {
    const timeout = deps.timeoutMs ?? ENTITLEMENT_SIGNAL_TIMEOUT_MS;
    const ms = typeof timeout === 'function' ? timeout() : timeout;
    try {
      await withTimeout(deps.redis.del(entitlementCacheKey(memberId)), ms, 'ent clear');
      await withTimeout(
        deps.redis.publish(entitlementChannel(memberId), ENTITLEMENTS_CHANGED_FRAME),
        ms,
        'entitlements.changed publish',
      );
    } catch (error) {
      deps.onError?.(memberId, error);
    }
  },
});

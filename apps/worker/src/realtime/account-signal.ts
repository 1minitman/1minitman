import {
  ACCOUNT_RESTRICTED_EVENT,
  AccountRestrictedDataSchema,
  ENTITLEMENTS_CHANGED_EVENT,
  ServerFrameSchema,
} from '@1minitman/contracts';
import type { SanctionAccountStatus as AccountStatus } from '@1minitman/db';
import { RedisClient } from 'bun';
import { publishTimeoutMs, timeoutValue, type PublishTimeout } from '../platform/redis-timeouts';

// The worker's copy of the API's AccountSignal (MOD-05-API-07, #391; MOD-05-WRK-01, TRX-217): when
// `restrictions.expire` lifts a sanction, the member's open clients learn at once. The cached
// entitlements `ent:{user_id}` are cleared first, so a client that refetches on either event reads
// the new set; then `account.restricted` and `entitlements.changed` are published on
// `ch:user:{user_id}`, the channel every API instance relays to the member's sockets. A failure is
// the caller's to log: the lift stays committed.

/** Every Redis command here has a timeout (1MM-STD-16 section 6). */
export const ACCOUNT_SIGNAL_TIMEOUT_MS = 1_000;

/** The API's `entitlementCacheKey` and `userChannel`. */
export const entitlementCacheKey = (userId: string) => `ent:${userId}`;
export const userChannel = (userId: string) => `ch:user:${userId}`;

/** The frames as the gateway relays them. */
export const accountRestrictedFrame = (status: AccountStatus) =>
  JSON.stringify(
    ServerFrameSchema.parse({
      type: ACCOUNT_RESTRICTED_EVENT,
      data: AccountRestrictedDataSchema.parse({ status }),
    }),
  );
export const ENTITLEMENTS_CHANGED_FRAME = JSON.stringify(
  ServerFrameSchema.parse({ type: ENTITLEMENTS_CHANGED_EVENT, data: {} }),
);

/** The part of Bun's `RedisClient` this needs. */
export interface AccountSignalRedis {
  del(key: string): Promise<unknown>;
  publish(channel: string, message: string): Promise<unknown>;
  close(): void;
}

export interface WorkerAccountSignal {
  changed(userId: string, status: AccountStatus): Promise<void>;
  close(): void;
}

// P-1006, TRX-782: the timeout may be a getter (`vendors.redis.publish_timeout_ms`), read at each
// command.
const withTimeout = async <T>(
  work: Promise<T>,
  timeout: PublishTimeout,
  what: string,
): Promise<T> => {
  const ms = timeoutValue(timeout);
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

export const createWorkerAccountSignal = (
  redis: AccountSignalRedis,
  timeoutMs: PublishTimeout = ACCOUNT_SIGNAL_TIMEOUT_MS,
): WorkerAccountSignal => ({
  async changed(userId, status) {
    await withTimeout(redis.del(entitlementCacheKey(userId)), timeoutMs, 'entitlements clear');
    await withTimeout(
      redis.publish(userChannel(userId), accountRestrictedFrame(status)),
      timeoutMs,
      'publish',
    );
    await withTimeout(
      redis.publish(userChannel(userId), ENTITLEMENTS_CHANGED_FRAME),
      timeoutMs,
      'publish',
    );
  },
  close: () => redis.close(),
});

/**
 * From `REDIS_URL`, or null without it (local runs): the lift is committed, no event is sent.
 * The timeout is the key last read by the runner (P-1006).
 */
export const accountSignalFromEnv = (
  env: Record<string, string | undefined>,
  connect: (url: string) => AccountSignalRedis = (url) => new RedisClient(url),
): WorkerAccountSignal | null => {
  const url = env.REDIS_URL?.trim();
  return url ? createWorkerAccountSignal(connect(url), publishTimeoutMs) : null;
};

export const accountSignalFromProcess = () => accountSignalFromEnv(process.env);

import { INBOX_CHANGED_EVENT, ServerFrameSchema } from '@1minitman/contracts';
import { timeoutValue, type PublishTimeout } from '../platform/redis-timeouts';
import type { InboxSignal } from './deliver';

// After an inbox row commits, the member's open clients refetch D16 and the tab badges
// (MOD-11 plan section 4.2, [DD §14]; GAP-MOD11-16): the cached count `badge:{user_id}` is
// cleared first, so a client that refetches on the event never reads the old count, then
// `inbox.changed` is published on `ch:user:{user_id}`, the channel every API instance relays to
// the member's sockets. A failure is the caller's to log: the row stays written and the badge
// rebuilds on read (coordinator, 9 Dec 2026).

/** Every Redis command here has a timeout (1MM-STD-16 section 6); the client queues while down. */
export const INBOX_SIGNAL_TIMEOUT_MS = 1_000;

export const badgeKey = (userId: string) => `badge:${userId}`;
/** The API's `userChannel` (apps/api/src/platform/realtime/channels.ts). */
export const userChannel = (userId: string) => `ch:user:${userId}`;

/** The frame as the gateway relays it: a valid server frame, with nothing about the row. */
export const INBOX_CHANGED_FRAME = JSON.stringify(
  ServerFrameSchema.parse({ type: INBOX_CHANGED_EVENT, data: {} }),
);

/** The part of Bun's `RedisClient` this needs. */
export interface InboxRedis {
  del(key: string): Promise<unknown>;
  publish(channel: string, message: string): Promise<unknown>;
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

export const createInboxSignal = (
  redis: InboxRedis,
  timeoutMs: PublishTimeout = INBOX_SIGNAL_TIMEOUT_MS,
): InboxSignal => ({
  async changed(userId) {
    await withTimeout(redis.del(badgeKey(userId)), timeoutMs, 'badge clear');
    await withTimeout(
      redis.publish(userChannel(userId), INBOX_CHANGED_FRAME),
      timeoutMs,
      'publish',
    );
  },
  close: () => redis.close(),
});

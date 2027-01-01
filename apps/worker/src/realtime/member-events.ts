import { RedisClient } from 'bun';
import { userChannel } from '../notifications/inbox-signal';
import { publishTimeoutMs, timeoutValue, type PublishTimeout } from '../platform/redis-timeouts';

// Member socket frames published by worker jobs after their writes commit (MOD-08-WRK-01, -03;
// TRX-242; coordinator 12 Dec 2026): `{type, data}` on `ch:user:{user_id}`, the channel every API
// instance relays to the member's sockets (as `inbox.changed` and MOD-07's `match.created`). Best
// effort: the rows are already written and clients refetch, so a failure is the caller's to log.
// Event names and shapes follow MOD-08-API-01's contract (P-0439).

/** Every Redis command here has a timeout (1MM-STD-16 section 6). */
export const MEMBER_EVENT_TIMEOUT_MS = 1_000;

export interface MemberEventRedis {
  publish(channel: string, message: string): Promise<unknown>;
  close(): void;
}

export interface MemberFrame {
  userId: string;
  type: string;
  data: Record<string, unknown>;
}

export interface MemberEvents {
  /** Publishes each frame; resolves to the number that failed. */
  publish(frames: readonly MemberFrame[]): Promise<number>;
  close(): void;
}

// P-1006, TRX-782: the timeout may be a getter (`vendors.redis.publish_timeout_ms`), read at each
// command.
const withTimeout = async <T>(work: Promise<T>, timeout: PublishTimeout): Promise<T> => {
  const ms = timeoutValue(timeout);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`publish timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const createMemberEvents = (
  redis: MemberEventRedis,
  timeoutMs: PublishTimeout = MEMBER_EVENT_TIMEOUT_MS,
): MemberEvents => ({
  async publish(frames) {
    let failed = 0;
    for (const frame of frames) {
      try {
        await withTimeout(
          redis.publish(
            userChannel(frame.userId),
            JSON.stringify({ type: frame.type, data: frame.data }),
          ),
          timeoutMs,
        );
      } catch {
        failed += 1;
      }
    }
    return failed;
  },
  close: () => redis.close(),
});

/**
 * From `REDIS_URL`, or null without it (local runs): no frame is sent; clients refetch. The
 * timeout is the key last read by the runner (P-1006).
 */
export const memberEventsFromEnv = (
  env: Record<string, string | undefined>,
  connect: (url: string) => MemberEventRedis = (url) => new RedisClient(url),
): MemberEvents | null => {
  const url = env.REDIS_URL?.trim();
  return url ? createMemberEvents(connect(url), publishTimeoutMs) : null;
};

/** The member channel from this process's environment, for a job's run (P-1367). */
export const memberEventsFromProcess = (): MemberEvents | null => memberEventsFromEnv(process.env);

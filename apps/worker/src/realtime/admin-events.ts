import { EventTypeSchema, TimestampSchema } from '@1minitman/contracts';
import { RedisClient } from 'bun';

// Admin stream events from the worker (MOD-01-WRK-followup-expiry-sse, GAP-MOD01-30). The admin
// SSE hub lives in the API, but every API instance relays `ch:admin:{admin_id}` from Redis to that
// admin's open tabs (TRX-053), so the worker publishes the same message the hub's
// `publishToAdmin` does and the tabs cannot tell the two apart. Only ids and the status travel,
// never the payload or the reason (TRX-116). A failure is the caller's to log: the bell row is
// already written and the console polls every 30 seconds.

/** Every Redis command here has a timeout (1MM-STD-16 section 6). */
export const ADMIN_EVENT_TIMEOUT_MS = 1_000;

/** The API's `adminChannel` (apps/api/src/platform/realtime/channels.ts). */
export const adminChannel = (adminId: string) => `ch:admin:${adminId}`;

/** The API's `APPROVAL_DECIDED_EVENT` (admin-access `approval-announcer.ts`). */
export const APPROVAL_DECIDED_EVENT = 'approval.decided';

/**
 * The message as the API's hub publishes it (`AdminChannelMessageSchema`): `permission: null`
 * addresses it to the one admin whose channel it is on, and the hub's filter lets it through to
 * that admin's live sessions only. `data` is the announcer's for a decided request.
 */
export const approvalDecidedMessage = (approvalId: string, status: string, at: Date) =>
  JSON.stringify({
    type: EventTypeSchema.parse(APPROVAL_DECIDED_EVENT),
    data: { approval_id: approvalId, status },
    permission: null,
    at: TimestampSchema.parse(at.toISOString()),
  });

/** The part of Bun's `RedisClient` this needs. */
export interface AdminEventRedis {
  publish(channel: string, message: string): Promise<unknown>;
  close(): void;
}

export interface AdminEvents {
  /** `approval.decided` to one admin's open tabs, on every API instance. */
  approvalDecided(adminId: string, approvalId: string, status: string): Promise<void>;
  close(): void;
}

const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T> => {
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

export const createAdminEvents = (
  redis: AdminEventRedis,
  {
    timeoutMs = ADMIN_EVENT_TIMEOUT_MS,
    now = () => new Date(),
  }: { timeoutMs?: number; now?: () => Date } = {},
): AdminEvents => ({
  async approvalDecided(adminId, approvalId, status) {
    await withTimeout(
      redis.publish(adminChannel(adminId), approvalDecidedMessage(approvalId, status, now())),
      timeoutMs,
    );
  },
  close: () => redis.close(),
});

/** From `REDIS_URL`, or null without it (local runs): expiry then sends no stream event. */
export const adminEventsFromEnv = (
  env: Record<string, string | undefined>,
  connect: (url: string) => AdminEventRedis = (url) => new RedisClient(url),
): AdminEvents | null => {
  const url = env.REDIS_URL?.trim();
  return url ? createAdminEvents(connect(url)) : null;
};

export const adminEventsFromProcess = () => adminEventsFromEnv(process.env);

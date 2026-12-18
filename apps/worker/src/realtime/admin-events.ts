import { EventTypeSchema, TimestampSchema } from '@1minitman/contracts';
import type { EscalationQueueRow } from '@1minitman/db';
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

/** The API's `ADMIN_ALL_CHANNEL`: events for every admin whose permission the filter accepts. */
export const ADMIN_ALL_CHANNEL = 'ch:admin:all';

/** The API's `escalation.created` (MOD-13-API-09, P-0587; plan §4.2). */
export const ESCALATION_CREATED_EVENT = 'escalation.created';
export const ESCALATION_PERMISSION = 'safety.escalations';

/**
 * `escalation.created` as the API's hub publishes it to `ch:admin:all`: the A15 queue row (no
 * name, number or place), to holders of `safety.escalations`, scoped by the member's country.
 * The hub's filter does not match scope yet (GAP-MOD01-20): global holders receive it.
 */
export const escalationCreatedMessage = (
  row: EscalationQueueRow,
  country: string | null,
  at: Date,
) =>
  JSON.stringify({
    type: EventTypeSchema.parse(ESCALATION_CREATED_EVENT),
    data: row,
    permission: ESCALATION_PERMISSION,
    scope: country ? { country } : {},
    at: TimestampSchema.parse(at.toISOString()),
  });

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
  /** `escalation.created` to the desk, on every API instance (`checkin.escalate`). */
  escalationCreated(row: EscalationQueueRow, country: string | null): Promise<void>;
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
  async escalationCreated(row, country) {
    await withTimeout(
      redis.publish(ADMIN_ALL_CHANNEL, escalationCreatedMessage(row, country, now())),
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

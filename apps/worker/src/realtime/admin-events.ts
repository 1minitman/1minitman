import { EventTypeSchema, TimestampSchema } from '@1minitman/contracts';
import type { EscalationQueueRow } from '@1minitman/db';
import { RedisClient } from 'bun';
import { publishTimeoutMs, timeoutValue, type PublishTimeout } from '../platform/redis-timeouts';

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
 * name, number or place), to holders of `safety.escalations`, scoped by the escalation as A15's
 * reads match it (P-1236, TRX-1010): the member's country and city, and the assignee.
 */
export const escalationCreatedMessage = (
  row: EscalationQueueRow,
  country: string | null,
  cityId: string | null,
  at: Date,
) =>
  JSON.stringify({
    type: EventTypeSchema.parse(ESCALATION_CREATED_EVENT),
    data: row,
    permission: ESCALATION_PERMISSION,
    scope: {
      rule: 'escalations',
      ...(country ? { country } : {}),
      ...(cityId ? { city: cityId } : {}),
      ...(row.assigned_admin_id ? { owner: row.assigned_admin_id } : {}),
    },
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

/** The API's `SECURITY_ALERT_EVENT` (admin-access `security-alerts.ts`). */
export const SECURITY_ALERT_EVENT = 'security.alert';
/** Who can act on a detection (MOD-17 plan §4.3 rule 1; coordinator, 22 Dec 2026). */
export const DETECTION_ALERT_PERMISSION = 'network.respond';

/**
 * `security.alert` for a new detection (MOD-17-WRK-02, P-0846; plan §4.2), to `ch:admin:all` for
 * holders of `network.respond`, in MOD-01's alert shape `{id, rule, admin_id}`: the detection's id
 * and rule, no admin, and never its subject (no address or prefix travels, TRX-116).
 */
export const detectionAlertMessage = (detectionId: string, rule: string, at: Date) =>
  JSON.stringify({
    type: EventTypeSchema.parse(SECURITY_ALERT_EVENT),
    data: { id: detectionId, rule, admin_id: null },
    permission: DETECTION_ALERT_PERMISSION,
    at: TimestampSchema.parse(at.toISOString()),
  });

/** The part of Bun's `RedisClient` this needs. */
export interface AdminEventRedis {
  publish(channel: string, message: string): Promise<unknown>;
  close(): void;
}

/** The API's `ADMIN_QUEUE_COUNTS` and the support inbox's queue (P-1202, TRX-976). */
export const QUEUE_COUNTS_EVENT = 'queue.counts';
export const SUPPORT_QUEUE = 'support';

/**
 * The support inbox's `queue.counts` as the API's support events publish it to `ch:admin:all`
 * (P-1202): a website ticket opened. A contact's ticket has no member and so no country: the
 * permission is the ticket's (`cases.read` on channel `safety`, else `support.tickets`) and the
 * scope names the inbox rule with no country or assignee, as the inbox reads such a ticket (P-1236):
 * only global holders see it.
 */
export const supportQueueCountsMessage = (channel: 'web_form' | 'safety', at: Date) =>
  JSON.stringify({
    type: EventTypeSchema.parse(QUEUE_COUNTS_EVENT),
    data: { queue: SUPPORT_QUEUE },
    permission: channel === 'safety' ? 'cases.read' : 'support.tickets',
    scope: { rule: 'tickets' },
    at: TimestampSchema.parse(at.toISOString()),
  });

export interface AdminEvents {
  /** `approval.decided` to one admin's open tabs, on every API instance. */
  approvalDecided(adminId: string, approvalId: string, status: string): Promise<void>;
  /** `escalation.created` to the desk, on every API instance (`checkin.escalate`). */
  escalationCreated(
    row: EscalationQueueRow,
    country: string | null,
    cityId: string | null,
  ): Promise<void>;
  /** `security.alert` for a new detection, on every API instance (`security.detect`, P-0846). */
  detectionRaised(detectionId: string, rule: string): Promise<void>;
  /** The support inbox's `queue.counts` for a website ticket (`contact.route_submissions`, P-1202). */
  supportQueueChanged(channel: 'web_form' | 'safety'): Promise<void>;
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

export const createAdminEvents = (
  redis: AdminEventRedis,
  {
    timeoutMs = ADMIN_EVENT_TIMEOUT_MS,
    now = () => new Date(),
  }: { timeoutMs?: PublishTimeout; now?: () => Date } = {},
): AdminEvents => ({
  async approvalDecided(adminId, approvalId, status) {
    await withTimeout(
      redis.publish(adminChannel(adminId), approvalDecidedMessage(approvalId, status, now())),
      timeoutMs,
    );
  },
  async escalationCreated(row, country, cityId) {
    await withTimeout(
      redis.publish(ADMIN_ALL_CHANNEL, escalationCreatedMessage(row, country, cityId, now())),
      timeoutMs,
    );
  },
  async detectionRaised(detectionId, rule) {
    await withTimeout(
      redis.publish(ADMIN_ALL_CHANNEL, detectionAlertMessage(detectionId, rule, now())),
      timeoutMs,
    );
  },
  async supportQueueChanged(channel) {
    await withTimeout(
      redis.publish(ADMIN_ALL_CHANNEL, supportQueueCountsMessage(channel, now())),
      timeoutMs,
    );
  },
  close: () => redis.close(),
});

/**
 * From `REDIS_URL`, or null without it (local runs): expiry then sends no stream event. The
 * timeout is the key last read by the runner (P-1006).
 */
export const adminEventsFromEnv = (
  env: Record<string, string | undefined>,
  connect: (url: string) => AdminEventRedis = (url) => new RedisClient(url),
): AdminEvents | null => {
  const url = env.REDIS_URL?.trim();
  return url ? createAdminEvents(connect(url), { timeoutMs: publishTimeoutMs }) : null;
};

export const adminEventsFromProcess = () => adminEventsFromEnv(process.env);

import { z } from 'zod';
import { PROBLEM_CODE_PATTERN } from '../errors/registry';
import { FieldErrorSchema } from './problem';
import { TimestampSchema } from './primitives';

/*
 * Realtime envelopes (MOD-00 plan sections 4.2 and 4.4): the member WebSocket at `/v1/ws`
 * ([TR §8.3], 1MM-ADR-0019, TRX-034) and the admin Server-Sent Events stream ([ADM §1.6]).
 * Feature modules add their own event payload schemas next to their routes and validate them
 * with these envelopes; the gateway validates every client frame with the same zod schemas as
 * REST.
 *
 * Sourced facts: one socket per signed-in device; the access token is sent in the first frame,
 * never in the URL; expiry closes the socket with a dedicated application close code so the
 * client refreshes and reconnects with exponential backoff and jitter (TRX-034); the client sends
 * `presence.heartbeat` every 30 s [TR §8.3]; `ws:conn:{user_id}` and `presence:{user_id}` live
 * 120 s [DD §14]. The frame names `auth`, `ready` and `error`, the close-code numbers and the
 * limits marked **Recommendation** are not in any source: GAP-MOD00-24.
 */

/** The member WebSocket path [TR §8.3]. */
export const MEMBER_WS_PATH = '/v1/ws';

/** The client sends `presence.heartbeat` this often [TR §8.3]. */
export const WS_HEARTBEAT_SECONDS = 30;

/** TTL of `ws:conn:{user_id}`; a socket silent for this long is closed [DD §14]. */
export const WS_CONNECTION_TTL_SECONDS = 120;

/**
 * Close codes. 1001 is the WebSocket standard "going away" (an instance draining on deploy);
 * the 4xxx codes are application codes (RFC 6455 section 7.4.2). TRX-034 names only "a dedicated
 * code" for expiry: the numbers are a **Recommendation** (GAP-MOD00-24).
 *
 * Client rule: `token_expired` and `unauthenticated` refresh the access token, then reconnect;
 * `session_revoked` signs out; every other code reconnects with exponential backoff and jitter.
 */
export const WS_CLOSE_CODES = {
  going_away: 1001,
  token_expired: 4001,
  unauthenticated: 4002,
  session_revoked: 4003,
  auth_timeout: 4004,
  invalid_frame: 4005,
  slow_consumer: 4006,
  dependency_unavailable: 4007,
  /** The socket kept sending over its per-minute frame cap after an error frame (TRX-267). */
  rate_limited: 4008,
} as const;
export type WsCloseReason = keyof typeof WS_CLOSE_CODES;

/** An event name: lower-case dotted words, as in [TR §8.3] (`presence.heartbeat`, `message.new`). */
export const EVENT_TYPE_PATTERN = /^[a-z][a-z_]*(\.[a-z][a-z_]*)*$/;
export const EventTypeSchema = z.string().max(64).regex(EVENT_TYPE_PATTERN);

/** A client-made frame id, echoed on the reply or error so the client can match them. */
export const ClientFrameIdSchema = z.string().min(1).max(64);

/** Every frame the client sends. `data` is validated by the event's own schema. */
export const ClientFrameSchema = z.strictObject({
  type: EventTypeSchema,
  id: ClientFrameIdSchema.optional(),
  data: z.unknown().optional(),
});
export type ClientFrame = z.infer<typeof ClientFrameSchema>;

/** The first frame: the member access token (TRX-034). Nothing else is accepted before it. */
export const WS_AUTH_FRAME = 'auth';
export const AuthFrameSchema = z.strictObject({
  type: z.literal(WS_AUTH_FRAME),
  id: ClientFrameIdSchema.optional(),
  data: z.strictObject({ token: z.string().min(1).max(4096) }),
});

/** Every frame the server sends. */
export const ServerFrameSchema = z.strictObject({
  type: EventTypeSchema,
  id: ClientFrameIdSchema.optional(),
  data: z.unknown(),
});
export type ServerFrame = z.infer<typeof ServerFrameSchema>;

/** Sent once the first frame is accepted; the client may send events from then on. */
export const WS_READY_FRAME = 'ready';
export const ReadyFrameDataSchema = z.strictObject({
  connection_id: z.uuid(),
  heartbeat_seconds: z.literal(WS_HEARTBEAT_SECONDS),
});

/** A refused frame. The socket stays open; `code` is a problem code of 1MM-STD-13. */
export const WS_ERROR_FRAME = 'error';
export const ErrorFrameDataSchema = z.strictObject({
  code: z.string().regex(PROBLEM_CODE_PATTERN),
  errors: z.array(FieldErrorSchema).optional(),
  retry_after_seconds: z.number().int().nonnegative().optional(),
});

/**
 * Client to server every `WS_HEARTBEAT_SECONDS` [TR §8.3]. No payload. A heartbeat that carries an
 * `id` is answered with a frame of the same type, that `id` and `data: {}` (P-1170, TRX-944), once
 * the session check and presence refresh have passed; one without an `id` is not answered.
 */
export const PRESENCE_HEARTBEAT = 'presence.heartbeat';
export const PresenceHeartbeatDataSchema = z.strictObject({}).optional();

/** Test-only event (MOD-00 plan section 4.2): relayed to every socket of the sender. */
export const ECHO_EVENT = 'echo';
export const EchoDataSchema = z.strictObject({ text: z.string().max(256) });

/**
 * A member's activity inbox changed (GAP-MOD11-16, decided by the coordinator 9 Dec 2026): sent on
 * `ch:user:{user_id}` once a row is in `inbox_items`, after `badge:{user_id}` is cleared, so open
 * clients refetch D16 and the tab badges. It carries nothing about the row: no template, params or
 * count (rule 23; which response carries the counts is GAP-MOD00-06).
 */
export const INBOX_CHANGED_EVENT = 'inbox.changed';
export const InboxChangedDataSchema = z.strictObject({});

/**
 * An agent replied on a member's support ticket (MOD-14-API-02, P-0544; plan §4.2): sent on
 * `ch:user:{user_id}` after the reply commits, never for an internal note (rule 5). It carries no
 * message text: the client fetches the messages. `agent_display_name` is the support-facing name
 * only (rule 7).
 */
export const SUPPORT_MESSAGE_NEW_EVENT = 'support.message.new';
export const SupportMessageNewDataSchema = z.strictObject({
  ticket_id: z.uuid(),
  message_id: z.uuid(),
  agent_display_name: z.string().nullable(),
  created_at: z.iso.datetime({ offset: true }),
});

/**
 * A sanction was created or lifted on the member's account (MOD-05 plan §4.2, [TR §8.3]; TRX-209):
 * sent on `ch:user:{user_id}` so open clients re-read `GET /v1/me/account-status` (H6, AS1). It
 * carries the account status only.
 */
export const ACCOUNT_RESTRICTED_EVENT = 'account.restricted';
export const AccountRestrictedDataSchema = z.strictObject({
  status: z.enum([
    'onboarding',
    'active',
    'restricted',
    'suspended',
    'banned',
    'deletion_pending',
    'deleted',
  ]),
});

/**
 * The member's entitlements changed (a sanction or a role change; MOD-05 plan §4.2): sent after
 * `ent:{user_id}` is cleared, so a client that refetches `GET /v1/me/entitlements` reads the new set.
 */
export const ENTITLEMENTS_CHANGED_EVENT = 'entitlements.changed';
export const EntitlementsChangedDataSchema = z.strictObject({});

/**
 * One admin Server-Sent Event [ADM §1.6]: the SSE `event` field is `type`; the `data` field is
 * this object as JSON. Feature modules define each event's `data` (MOD-01 `session.revoked`,
 * MOD-09 `queue.counts`, ...).
 */
export const AdminStreamEventSchema = z.strictObject({
  type: EventTypeSchema,
  data: z.unknown(),
  at: TimestampSchema,
});
export type AdminStreamEvent = z.infer<typeof AdminStreamEventSchema>;

/**
 * MOD-01 `session.revoked` (rule 20, [ADM A03]): this tab's session has ended (revoked by the
 * admin elsewhere, by another admin, or by a password change or factor removal). The console
 * leaves for sign-in within 5 s; the next request would be refused with `session_expired` anyway.
 */
export const ADMIN_SESSION_REVOKED = 'session.revoked';
export const AdminSessionRevokedDataSchema = z.strictObject({});

/**
 * MOD-01 `security.alert` (rule 22, TRX-121): a sign-in alert was raised. Sent to the admin it is
 * about (except `spray`) and to every holder of `admins.manage`; the bell row is written with it.
 */
export const ADMIN_SECURITY_ALERT = 'security.alert';
export const AdminSecurityAlertEventDataSchema = z.strictObject({
  id: z.uuid(),
  rule: z.string(),
  admin_id: z.uuid().nullable(),
});

/**
 * MOD-01 `audit.appended` (GAP-MOD01-05 (e), TRX-121): an audit row was committed. Sent to
 * holders of `audit.read`; the console refreshes an open audit list. The id is a 64-bit number
 * as text.
 */
export const ADMIN_AUDIT_APPENDED = 'audit.appended';
export const AdminAuditAppendedDataSchema = z.strictObject({
  id: z.string().regex(/^\d{1,19}$/),
  action: z.string(),
  created_at: TimestampSchema,
});

/**
 * MOD-02 `config.changed` (plan §4.2, GAP-MOD02-34, GAP-MOD02-37): a flag, remote-config, rate
 * limit, vendor or market change was committed, by an approval or a kill switch turned off. Sent
 * to the active super admins, each of whom also gets an `admin_notifications` row; in every
 * environment. `action` is the audit action; `enabled` and `killed` only for a kill switch.
 */
export const ADMIN_CONFIG_CHANGED = 'config.changed';
export const CONFIG_CHANGED_KINDS = [
  'flag',
  'remote_config',
  'rate_limit',
  'vendor',
  'country',
  'city',
] as const;
export const AdminConfigChangedDataSchema = z.strictObject({
  kind: z.enum(CONFIG_CHANGED_KINDS),
  key: z.string().min(1).max(160),
  action: EventTypeSchema,
  enabled: z.boolean().optional(),
  killed: z.boolean().optional(),
});
export type AdminConfigChangedData = z.infer<typeof AdminConfigChangedDataSchema>;

/**
 * MOD-04 `case.claimed` (MOD-04-API-05, TRX-206, [ADM §1.6]): a review case was claimed or released
 * (`claimed_by` null), so open queues update the row. Sent to holders of the queue's permission,
 * scoped by the case's country and queue.
 */
export const ADMIN_CASE_CLAIMED = 'case.claimed';
export const AdminCaseClaimedDataSchema = z.strictObject({
  queue: z.string().min(1).max(60),
  case_ids: z.array(z.uuid()).min(1),
  media_id: z.uuid().nullable(),
  claimed_by: z.uuid().nullable(),
});

/**
 * MOD-04 `queue.counts` (MOD-04-API-05, TRX-206, [ADM §1.6]): a queue's open count changed (a
 * decision). It carries the queue only: counts depend on each admin's scope, so the console
 * refetches its own instead of reading another country's volume from the event.
 */
export const ADMIN_QUEUE_COUNTS = 'queue.counts';
export const AdminQueueCountsDataSchema = z.strictObject({ queue: z.string().min(1).max(60) });

/**
 * MOD-09 `case.updated` (MOD-09-API-06, P-0487, TRX-279, [ADM §1.6]; GAP-MOD09-42): an A14 case
 * was decided, escalated or assigned, so open queues and detail views refetch it. Ids and states
 * only, never member data. Sent to holders of `cases.read`, scoped by the case's country and queue.
 */
export const ADMIN_CASE_UPDATED = 'case.updated';
export const AdminCaseUpdatedDataSchema = z.strictObject({
  queue: z.string().min(1).max(60),
  case_ids: z.array(z.uuid()).min(1),
  status: z.string().min(1).max(40),
});

/**
 * MOD-14 admin real-time (plan §4.2: `support.message.new`, `support.ticket.assigned`,
 * `queue.counts`; P-1202, TRX-976; GAP-MOD14-26, GAP-MOD14-61): the staff inbox and an open ticket
 * refetch on these instead of polling. Ids and states only, never a message's text, and nothing of
 * a member typing. Sent to every admin holding the ticket's permission (`support.tickets`, or
 * `cases.read` for a ticket on channel `safety`), scoped by the member's country.
 *
 * `support.message.new` on the admin stream: a message was added to a ticket, by its member or
 * visitor (`member`), as an agent's reply (`agent`) or as an internal note (`note`). The member's
 * own `support.message.new` (`SupportMessageNewDataSchema`) is a different event on another channel.
 */
export const ADMIN_SUPPORT_MESSAGE_NEW = 'support.message.new';
export const ADMIN_SUPPORT_MESSAGE_KINDS = ['member', 'agent', 'note'] as const;
export const AdminSupportMessageNewDataSchema = z.strictObject({
  ticket_id: z.uuid(),
  message_id: z.uuid(),
  kind: z.enum(ADMIN_SUPPORT_MESSAGE_KINDS),
});
export type AdminSupportMessageNewData = z.infer<typeof AdminSupportMessageNewDataSchema>;

/** `support.ticket.assigned`: a ticket's assignee changed; `null` when it went back to the queue. */
export const ADMIN_SUPPORT_TICKET_ASSIGNED = 'support.ticket.assigned';
export const AdminSupportTicketAssignedDataSchema = z.strictObject({
  ticket_id: z.uuid(),
  assignee_admin_id: z.uuid().nullable(),
});
export type AdminSupportTicketAssignedData = z.infer<typeof AdminSupportTicketAssignedDataSchema>;

/**
 * The support inbox's `queue.counts` (`AdminQueueCountsDataSchema`): a ticket opened, or its status
 * changed. Not one of the A04 queue counts (`QUEUE_COUNTS`): the console refetches its inbox.
 */
export const ADMIN_SUPPORT_QUEUE = 'support';

/** The client falls back to polling this often while the stream is down [ADM §1.6]. */
export const ADMIN_STREAM_POLL_SECONDS = 30;

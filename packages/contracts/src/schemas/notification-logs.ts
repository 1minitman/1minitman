import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { NotificationChannelSchema, TEMPLATE_CODE_PATTERN } from './notification-templates';
import { cursorPage, directedListQuerySchema } from './pagination';

/*
 * The A26 logs of MOD-11 (MOD-11-API-06; plan §4, [ADM A26], rule 20; TRX-165): notifications,
 * e-mail suppressions and trusted-contact messages, read-only but for removing a suppression.
 * Parameters are shown by name only (GAP-MOD11-22); an address never appears in a path, a query
 * or an answer except masked (GAP-MOD11-23, GAP-MOD11-26); phone numbers are masked
 * (GAP-MOD11-25).
 */

/** `delivery_status_t` [SQL]. */
export const DELIVERY_STATUSES = [
  'queued',
  'batched',
  'throttled',
  'sent',
  'delivered',
  'opened',
  'failed',
  'suppressed',
] as const;
export const DeliveryStatusSchema = z.enum(DELIVERY_STATUSES);

/**
 * Rule 20 [ADM A26]: the logs show 90 days, 24 hours unless asked. A constant until the
 * retention keys exist (GAP-MOD11-08, interim).
 */
export const NOTIFICATION_LOG_DAYS = 90;
export const NOTIFICATION_LOG_DEFAULT_HOURS = 24;

const instant = z.iso.datetime({ offset: true });

/**
 * The window every A26 log takes, on `created_at`: `from` (inclusive) and `to` (exclusive).
 * Without `from` it starts 24 hours before `to` (or now); a `from` older than 90 days, or not
 * before `to`, is a 422 from the API, which knows the time.
 */
const windowQuery = {
  from: instant.optional(),
  to: instant.optional(),
};

export const AdminNotificationLogSchema = z
  .object({
    id: z.uuid(),
    created_at: z.string(),
    /** The member; null when the recipient is not a member (`recipient_kind`). */
    user_id: z.uuid().nullable(),
    recipient_kind: z.string(),
    template_code: z.string().nullable(),
    broadcast_id: z.uuid().nullable(),
    channel: NotificationChannelSchema,
    locale: z.string(),
    status: DeliveryStatusSchema,
    scheduled_for: z.string(),
    sent_at: z.string().nullable(),
    provider: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
    /** A coded reason from the worker (`suppressed:hard_bounce`, a sender failure); never an address. */
    error: z.string().nullable(),
    /** The names of the parameters, never their values (rule 20, GAP-MOD11-22). */
    param_keys: z.array(z.string()),
  })
  .openapi('AdminNotificationLog');

export const AdminNotificationLogPageSchema = cursorPage(AdminNotificationLogSchema).openapi(
  'AdminNotificationLogPage',
);

export const AdminNotificationLogListQuerySchema = directedListQuerySchema(
  ['created_at:desc', 'created_at:asc'],
  'created_at:desc',
).extend({
  template_code: z.string().regex(TEMPLATE_CODE_PATTERN).optional(),
  channel: NotificationChannelSchema.optional(),
  status: DeliveryStatusSchema.optional(),
  provider: z.string().min(1).max(40).optional(),
  user_id: z.uuid().optional(),
  ...windowQuery,
});

/** `email_suppressions.reason` [SQL]. */
export const EMAIL_SUPPRESSION_REASONS = [
  'hard_bounce',
  'complaint',
  'unsubscribe_marketing',
  'manual',
] as const;
export const EmailSuppressionReasonSchema = z.enum(EMAIL_SUPPRESSION_REASONS);

/** One suppression: the address masked (`maskEmail`), never an id or a hash (GAP-MOD11-23). */
export const AdminEmailSuppressionSchema = z
  .object({
    email_masked: z.string(),
    reason: EmailSuppressionReasonSchema,
    created_at: z.string(),
  })
  .openapi('AdminEmailSuppression');

export const AdminEmailSuppressionPageSchema = cursorPage(AdminEmailSuppressionSchema).openapi(
  'AdminEmailSuppressionPage',
);

/** `GET /email-suppressions`: newest first, the hidden row id breaking ties (GAP-MOD11-26). */
export const AdminEmailSuppressionListQuerySchema = directedListQuerySchema(
  ['created_at:desc'],
  'created_at:desc',
).extend({ reason: EmailSuppressionReasonSchema.optional() });

const address = z.string().trim().toLowerCase().max(254).pipe(z.email());

/** Exact search: the address in the body, never in a path or a query (GAP-MOD11-23). */
export const AdminEmailSuppressionSearchSchema = z
  .object({ email: address })
  .strict()
  .openapi('AdminEmailSuppressionSearch');

/**
 * Removal: the address and a reason (rule 5). An `unsubscribe_marketing` row is the member's own
 * choice and is refused with 409 (GAP-MOD11-24).
 */
export const AdminEmailSuppressionRemoveSchema = z
  .object({ email: address, reason: AdminReasonSchema })
  .strict()
  .openapi('AdminEmailSuppressionRemove');

/** `trusted_contact_messages` CHECKs [SQL]. */
export const TRUSTED_MESSAGE_KINDS = [
  'opt_in_request',
  'date_shared',
  'missed_checkin',
  'stop_confirmation',
  'reply_yes',
  'reply_stop',
  'reply_other',
] as const;
export const TRUSTED_MESSAGE_DIRECTIONS = ['outbound', 'inbound'] as const;

/** One message to or from a trusted contact; bodies are never stored (GAP-MOD11-25). */
export const AdminTrustedContactMessageSchema = z
  .object({
    id: z.uuid(),
    created_at: z.string(),
    /** The member whose trusted contact it is. */
    user_id: z.uuid(),
    /** `maskPhone`: the dial code, `***` and the last two digits. */
    contact_masked: z.string(),
    kind: z.enum(TRUSTED_MESSAGE_KINDS),
    direction: z.enum(TRUSTED_MESSAGE_DIRECTIONS),
    channel: z.enum(['sms', 'whatsapp']).nullable(),
    status: DeliveryStatusSchema,
    provider: z.string().nullable(),
  })
  .openapi('AdminTrustedContactMessage');

export const AdminTrustedContactMessagePageSchema = cursorPage(
  AdminTrustedContactMessageSchema,
).openapi('AdminTrustedContactMessagePage');

export const AdminTrustedContactMessageListQuerySchema = directedListQuerySchema(
  ['created_at:desc', 'created_at:asc'],
  'created_at:desc',
).extend({
  kind: z.enum(TRUSTED_MESSAGE_KINDS).optional(),
  direction: z.enum(TRUSTED_MESSAGE_DIRECTIONS).optional(),
  status: DeliveryStatusSchema.optional(),
  user_id: z.uuid().optional(),
  ...windowQuery,
});

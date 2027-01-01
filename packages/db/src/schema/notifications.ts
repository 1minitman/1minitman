import { sql } from 'drizzle-orm';
import {
  boolean,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, citext, sha256Hash, TIMESTAMPTZ } from './types';

// Notifications [TR §4.2]. Constraints, indexes and foreign keys are owned by the SQL
// migrations; models carry only what queries need: names, types, nullability, defaults.

/** `notif_channel_t` [SQL]. */
export const NOTIFICATION_CHANNELS = ['push', 'email', 'sms', 'whatsapp', 'in_app'] as const;
export const notifChannel = pgEnum('notif_channel_t', NOTIFICATION_CHANNELS);
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** `delivery_status_t` [SQL]. */
export const deliveryStatus = pgEnum('delivery_status_t', [
  'queued',
  'batched',
  'throttled',
  'sent',
  'delivered',
  'opened',
  'failed',
  'suppressed',
]);

/** `app_locale` domain [SQL]. */
export const APP_LOCALES = ['en', 'pcm', 'fr'] as const;
export type AppLocale = (typeof APP_LOCALES)[number];

/**
 * `notifications.recipient_kind` CHECK [SQL] (v3.4 W3 / B5; `admin` from migration 0009, TRX-109;
 * `signup` from 0023, GAP-MOD11-12).
 */
export const NOTIFICATION_RECIPIENT_KINDS = [
  'member',
  'waitlist',
  'newsletter',
  'contact',
  'applicant',
  'story_partner',
  'investor_contact',
  'admin',
  'signup',
] as const;
export type NotificationRecipientKind = (typeof NOTIFICATION_RECIPIENT_KINDS)[number];

/**
 * The notification outbox and delivery log [TR §4.2]: rows are written in the same transaction as
 * the change that causes them (`writeOutbox()`), and `notifications.deliver` sends them.
 */
export const notifications = pgTable('notifications', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  userId: uuid('user_id'),
  templateCode: text('template_code'),
  channel: notifChannel().notNull(),
  locale: text().$type<AppLocale>().notNull(),
  params: jsonb().notNull().default({}),
  dedupeKey: text('dedupe_key'),
  collapseKey: text('collapse_key'),
  status: deliveryStatus().notNull().default('queued'),
  scheduledFor: timestamp('scheduled_for', TIMESTAMPTZ).notNull().defaultNow(),
  silent: boolean().notNull().default(false),
  provider: text(),
  providerMsgId: text('provider_msg_id'),
  attempts: smallint().notNull().default(0),
  error: text(),
  sentAt: timestamp('sent_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  recipientKind: text('recipient_kind')
    .$type<NotificationRecipientKind>()
    .notNull()
    .default('member'),
  recipientEnc: bytea('recipient_enc'),
  recipientHash: bytea('recipient_hash'),
  recipientRefId: uuid('recipient_ref_id'),
  broadcastId: uuid('broadcast_id'),
  /** The member the notification is about (P-1033, migration 0300); a block clears by it. */
  actorUserId: uuid('actor_user_id'),
  /**
   * The locale the delivered copy was written in (P-1420, migration 0378; rule 14): `en` while
   * `locale` is not marks a fallback. Null until the worker renders the row.
   */
  copyLocale: text('copy_locale').$type<AppLocale>(),
});

/** `notification_templates.throttle` kinds (migration 0033, GAP-MOD11-01). */
export const NOTIFICATION_THROTTLE_KINDS = [
  'instant',
  'batch',
  'collapse',
  'daily',
  'once',
  'schedule',
] as const;
/**
 * A template's machine-readable throttle (GAP-MOD11-01, TRX-081). `daily` without `local_time` is
 * the first eligible send of the member's local day; `once` without `window_seconds` is once ever
 * (per `by` when given); `schedule` days count from the trigger (day 0).
 */
export type NotificationThrottle =
  | { kind: 'instant' }
  | { kind: 'batch'; window_seconds: number }
  | { kind: 'collapse'; by: string }
  | { kind: 'daily'; local_time?: string }
  | { kind: 'once'; by?: string; window_seconds?: number }
  | { kind: 'schedule'; days: number[] };

/**
 * The template catalogue (`N01`…, `W01`…) [DD §1]: which channels a template uses and whether it
 * is switched on. The enqueue port reads it to write one outbox row per channel.
 */
export const notificationTemplates = pgTable('notification_templates', {
  code: text().primaryKey(),
  categoryKey: text('category_key').notNull(),
  channels: notifChannel().array().notNull(),
  requiredChannels: notifChannel('required_channels').array().notNull().default([]),
  titleKey: text('title_key').notNull(),
  bodyKey: text('body_key').notNull(),
  deepLink: text('deep_link').notNull(),
  emailTemplate: text('email_template'),
  throttleRule: text('throttle_rule').notNull(),
  throttle: jsonb().$type<NotificationThrottle>().notNull().default({ kind: 'instant' }),
  bypassQuietHours: boolean('bypass_quiet_hours').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  version: integer().notNull().default(1),
});

/** `email_suppressions.reason` CHECK [SQL]. */
export const EMAIL_SUPPRESSION_REASONS = [
  'hard_bounce',
  'complaint',
  'unsubscribe_marketing',
  'manual',
] as const;
export type EmailSuppressionReason = (typeof EMAIL_SUPPRESSION_REASONS)[number];

/**
 * Addresses that get no mail (MOD-11 rule 13). `id` (migration 0029, GAP-MOD11-26) is only the
 * keyset tie-break of the admin list: never returned except inside a cursor.
 */
export const emailSuppressions = pgTable('email_suppressions', {
  email: citext().primaryKey(),
  reason: text().$type<EmailSuppressionReason>().notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  id: uuid()
    .notNull()
    .default(sql`uuid_v7()`),
});

/**
 * Member e-mail unsubscribe links (migration 0192, P-0560): the SHA-256 of the token only, one
 * member and category each, valid until `expires_at`. No app role reads it: the functions
 * `issue_email_unsubscribe_token` and `email_unsubscribe_target` are the only way in.
 */
export const emailUnsubscribeTokens = pgTable('email_unsubscribe_tokens', {
  tokenHash: sha256Hash('token_hash').primaryKey(),
  userId: uuid('user_id').notNull(),
  categoryKey: text('category_key').notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
});

/**
 * MOD-13's messages to trusted contacts and their replies; bodies are not stored [SQL]. Read
 * here only, for the A26 log (GAP-MOD11-25).
 */
export const trustedContactMessages = pgTable('trusted_contact_messages', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  trustedContactId: uuid('trusted_contact_id').notNull(),
  meetupId: uuid('meetup_id'),
  direction: text().notNull(),
  kind: text().notNull(),
  provider: text(),
  providerMsgId: text('provider_msg_id'),
  status: deliveryStatus().notNull().default('queued'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  channel: notifChannel(),
  // The sender's retry state (migration 0176, P-0582, TRX-367).
  attempts: smallint().notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', TIMESTAMPTZ),
  leaseUntil: timestamp('lease_until', TIMESTAMPTZ),
  lastError: text('last_error'),
});

/**
 * D16 rows [SQL `inbox_items`]: one for every push (rule 3), written by `notifications.deliver`.
 * Row-level security `inbox_own`: a member transaction sees its own rows only. Read by
 * `GET /v1/me/activity` and marked by `POST /v1/me/activity/read-all` (MOD-11-API-03).
 * P-1416 (0377, TRX-1191): a row is a template's or a broadcast's, exactly one; a broadcast row's
 * `params` hold the copy sent (`title`, `body`).
 */
export const inboxItems = pgTable('inbox_items', {
  id: uuid()
    .primaryKey()
    .default(sql`uuid_v7()`),
  userId: uuid('user_id').notNull(),
  templateCode: text('template_code'),
  broadcastId: uuid('broadcast_id'),
  params: jsonb().notNull().default({}),
  actorUserId: uuid('actor_user_id'),
  deepLink: text('deep_link').notNull(),
  groupKey: text('group_key'),
  readAt: timestamp('read_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

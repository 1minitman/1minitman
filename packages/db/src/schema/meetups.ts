import {
  boolean,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { actorKind } from './admin';
import { otpChannel } from './identity';
import { feeling } from './messaging';
import { e164, geographyPoint, sha256Hash, TIMESTAMPTZ } from './types';

// Meet-ups and personal safety: the MOD-13 tables (MOD-13-DB-01, P-0541; MOD-13 plan §3.1).
// Constraints, indexes, foreign keys, triggers and row-level policies are owned by the SQL
// migrations (baseline, 0007's check-in window, 0080's trusted-contact policies); models carry only
// what queries need: names, types, nullability, defaults. `trusted_contact_messages` is modelled
// in `./notifications` (MOD-11's A26 log reads it) and is not repeated here.
//
const uuidV7 = sql`uuid_v7()`;

// Location (personal safety): `safety_checkins.last_coarse_location` is the only column here that
// holds a member's whereabouts; `safety.location.purge` deletes it 30 days after the meet-up
// (MOD-13 plan §3.1, [DD §8]). `venues.location` is a public place, never a member's address
// (`CHECK (is_public_place)`).

/** Enum `meetup_kind_t`: a date with a match, or a group event. */
export const MEETUP_KINDS = ['date', 'group'] as const;
export const meetupKind = pgEnum('meetup_kind_t', MEETUP_KINDS);

/** Enum `meetup_status_t`. */
export const MEETUP_STATUSES = [
  'draft',
  'proposed',
  'accepted',
  'new_time_suggested',
  'scheduled',
  'cancelled',
  'completed',
  'expired',
] as const;
export const meetupStatus = pgEnum('meetup_status_t', MEETUP_STATUSES);

/** Enum `meetup_join_rule_t` (group events). */
export const MEETUP_JOIN_RULES = ['any_member', 'approve', 'verified_only'] as const;
export const meetupJoinRule = pgEnum('meetup_join_rule_t', MEETUP_JOIN_RULES);

/** Enum `rsvp_status_t` (capacity counts `going` only). */
export const RSVP_STATUSES = [
  'invited',
  'going',
  'maybe',
  'declined',
  'pending_approval',
  'waitlist',
  'cancelled',
] as const;
export const rsvpStatus = pgEnum('rsvp_status_t', RSVP_STATUSES);

/** Enum `trusted_status_t` (LG4: Active, or Waiting for yes). */
export const TRUSTED_STATUSES = ['waiting_opt_in', 'active', 'opted_out', 'removed'] as const;
export const trustedStatus = pgEnum('trusted_status_t', TRUSTED_STATUSES);

/** Enum `checkin_status_t` (EV5). */
export const CHECKIN_STATUSES = [
  'scheduled',
  'due',
  'ok',
  'snoozed',
  'alerted',
  'escalated',
  'cancelled',
] as const;
export const checkinStatus = pgEnum('checkin_status_t', CHECKIN_STATUSES);

/** Enum `escalation_kind_t` (A15). */
export const ESCALATION_KINDS = [
  'missed_checkin',
  'need_help',
  'emergency_call',
  'urgent_report',
  'money_scam_pattern',
] as const;
export const escalationKind = pgEnum('escalation_kind_t', ESCALATION_KINDS);

/** EV2 curated public places. `location` is the place, never a member's. PII: none. */
export const venues = pgTable('venues', {
  id: uuid().primaryKey().default(uuidV7),
  googlePlaceId: text('google_place_id'),
  name: text().notNull(),
  area: text(),
  cityId: integer('city_id'),
  category: text().notNull(),
  location: geographyPoint().notNull(),
  busyHoursNote: text('busy_hours_note'),
  tags: text()
    .array()
    .notNull()
    .default(sql`'{}'`),
  isPublicPlace: boolean('is_public_place').notNull().default(true),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** One model, two kinds: a date (conversation) or a group event (group). PII: personal. */
export const meetups = pgTable('meetups', {
  id: uuid().primaryKey().default(uuidV7),
  kind: meetupKind().notNull(),
  title: text().notNull(),
  costNote: text('cost_note'),
  createdBy: uuid('created_by').notNull(),
  conversationId: uuid('conversation_id'),
  groupId: uuid('group_id'),
  venueId: uuid('venue_id').notNull(),
  startsAt: timestamp('starts_at', TIMESTAMPTZ).notNull(),
  endsAt: timestamp('ends_at', TIMESTAMPTZ).notNull(),
  capacity: smallint(),
  joinRule: meetupJoinRule('join_rule').notNull().default('verified_only'),
  status: meetupStatus().notNull().default('proposed'),
  shareWithTrusted: boolean('share_with_trusted').notNull().default(true),
  inviteExpiresAt: timestamp('invite_expires_at', TIMESTAMPTZ),
  reminderSentAt: timestamp('reminder_sent_at', TIMESTAMPTZ),
  cancelledAt: timestamp('cancelled_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  cancelledByKind: actorKind('cancelled_by_kind'),
  cancelledByAdmin: uuid('cancelled_by_admin'),
  cancelReasonCode: text('cancel_reason_code'),
  cancelNote: text('cancel_note'),
});

/** EV4 invite and RSVP. PII: personal. */
export const meetupRsvps = pgTable(
  'meetup_rsvps',
  {
    meetupId: uuid('meetup_id').notNull(),
    userId: uuid('user_id').notNull(),
    status: rsvpStatus().notNull().default('invited'),
    addedToCalendar: boolean('added_to_calendar').notNull().default(false),
    respondedAt: timestamp('responded_at', TIMESTAMPTZ),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.meetupId, table.userId] })],
);

/** EV4 "Suggest another" time; `status` pending, accepted, declined or superseded. PII: personal. */
export const meetupTimeProposals = pgTable('meetup_time_proposals', {
  id: uuid().primaryKey().default(uuidV7),
  meetupId: uuid('meetup_id').notNull(),
  proposedBy: uuid('proposed_by').notNull(),
  startsAt: timestamp('starts_at', TIMESTAMPTZ).notNull(),
  status: text().notNull().default('pending'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** EV6 private feedback. PII: personal. */
export const meetupFeedback = pgTable(
  'meetup_feedback',
  {
    meetupId: uuid('meetup_id').notNull(),
    userId: uuid('user_id').notNull(),
    feeling: feeling().notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.meetupId, table.userId] })],
);

/**
 * LG4 trusted contacts (up to 3, opt-in by reply). `phone` is the `e164` domain. PII: personal
 * (third party).
 */
export const trustedContacts = pgTable('trusted_contacts', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  name: text().notNull(),
  phone: e164().notNull(),
  channel: otpChannel().notNull().default('whatsapp'),
  status: trustedStatus().notNull().default('waiting_opt_in'),
  optInSentAt: timestamp('opt_in_sent_at', TIMESTAMPTZ),
  optedInAt: timestamp('opted_in_at', TIMESTAMPTZ),
  optedOutAt: timestamp('opted_out_at', TIMESTAMPTZ),
  removedAt: timestamp('removed_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  relationship: text(),
});

/** LG5 tokenised link for one trusted contact; only the token's hash is stored. PII: personal. */
export const meetupShares = pgTable('meetup_shares', {
  id: uuid().primaryKey().default(uuidV7),
  meetupId: uuid('meetup_id').notNull(),
  userId: uuid('user_id').notNull(),
  trustedContactId: uuid('trusted_contact_id').notNull(),
  tokenHash: sha256Hash('token_hash').notNull(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
  firstViewedAt: timestamp('first_viewed_at', TIMESTAMPTZ),
  viewCount: integer('view_count').notNull().default(0),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * EV5 safety check-in, one per meet-up and member. `lastCoarseLocation` is sensitive: deleted
 * 30 days after the meet-up by `safety.location.purge`. PII: sensitive.
 */
export const safetyCheckins = pgTable('safety_checkins', {
  id: uuid().primaryKey().default(uuidV7),
  meetupId: uuid('meetup_id').notNull(),
  userId: uuid('user_id').notNull(),
  status: checkinStatus().notNull().default('scheduled'),
  dueAt: timestamp('due_at', TIMESTAMPTZ).notNull(),
  respondBy: timestamp('respond_by', TIMESTAMPTZ).notNull(),
  snoozeCount: smallint('snooze_count').notNull().default(0),
  respondedAt: timestamp('responded_at', TIMESTAMPTZ),
  response: text(),
  lastCoarseLocation: geographyPoint('last_coarse_location'),
  alertSentAt: timestamp('alert_sent_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** A15 safety escalations (`SE-n`), the highest-priority queue. PII: sensitive. */
export const safetyEscalations = pgTable('safety_escalations', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  kind: escalationKind().notNull(),
  checkinId: uuid('checkin_id'),
  meetupId: uuid('meetup_id'),
  reportId: uuid('report_id'),
  status: text().notNull().default('open'),
  contactsNotifiedAt: timestamp('contacts_notified_at', TIMESTAMPTZ),
  assignedAdminId: uuid('assigned_admin_id'),
  acknowledgedAt: timestamp('acknowledged_at', TIMESTAMPTZ),
  resolvedAt: timestamp('resolved_at', TIMESTAMPTZ),
  notes: text(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  publicRef: text('public_ref')
    .notNull()
    .default(sql`('SE-'::text || nextval('safety_escalation_ref_seq'::regclass))`),
  outcome: text(),
  /** POST /v1/safety/help's idempotency key (0161, P-0563): unique per member. */
  clientId: uuid('client_id'),
});

/** A15 append-only escalation timeline (`forbid_mutation`). PII: sensitive. */
export const safetyEscalationUpdates = pgTable('safety_escalation_updates', {
  id: uuid().primaryKey().default(uuidV7),
  escalationId: uuid('escalation_id').notNull(),
  adminId: uuid('admin_id'),
  kind: text().notNull(),
  contactMethod: text('contact_method'),
  authorityName: text('authority_name'),
  contactedAt: timestamp('contacted_at', TIMESTAMPTZ),
  authorityReference: text('authority_reference'),
  outcome: text(),
  note: text(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

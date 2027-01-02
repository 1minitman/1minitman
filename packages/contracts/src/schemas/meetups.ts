import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { FEELINGS } from './messaging';
import {
  DeliveryStatusSchema,
  TRUSTED_MESSAGE_DIRECTIONS,
  TRUSTED_MESSAGE_KINDS,
} from './notification-logs';
import { CursorSchema, E164Schema } from './primitives';
import { boundedText } from './text';

// Meet-ups and personal safety (MOD-13-API-01, P-0548; MOD-13 plan §4.1, §4.2, §4.4; TR §8.2 with
// TRX-026, TRX-034, TRX-037; TRX-333). The value lists mirror the schema's enums and CHECKs
// (migration 0001); the contracts package does not depend on the database package, so `apps/api`
// `surfaces/meetups-enums.test.ts` pins them to the database's labels. Wire fields are snake_case
// (GAP-STD15-03: the source's `conversationId`, `groupId`, `shareWithTrusted`, `meetupId`,
// `clientId` are `conversation_id`, `group_id`, `share_with_trusted`, `meetup_id`, `client_id`).
//
// Location (rule 20, TRX-328): no member- or public-facing schema carries a member's location. A
// venue's point is a public place (`CHECK (is_public_place)`), and a member sees a venue's distance
// only as a whole number of kilometres. The one place a member's whereabouts appears is LG5's
// alert-only coarse area (`PublicShareSchema.coarse_area`, two decimals, about 1 km), exactly as
// `meetup_share_view()` (0142) returns it, and the A15 reveal (staff only). No route takes a
// location from the member while GAP-MOD13-03 is open (api-coordinator, 15 Dec 2026).
//
// The hard bounds below are the database ceilings, each cited. The admin-managed values are read
// from configuration and enforced by the API: `meetup.default_duration_minutes`,
// `meetup.invite_expiry_hours`, `checkin.response_minutes`, `checkin.snooze_minutes`,
// `checkin.max_snoozes` (≤ the ceiling 6), `trusted_contacts.max` (≤ the ceiling 3),
// `share_link.expiry_hours_after`. Columns with no CHECK (a venue's area, tags, a place id, a
// share token) carry no invented bound.

// ---- Value lists (database enums and CHECKs) ----

/** Enum `meetup_kind_t`: a date with a match, or a group event (rule 2). */
export const MEETUP_KINDS = ['date', 'group'] as const;
export const MeetupKindSchema = z.enum(MEETUP_KINDS).openapi('MeetupKind');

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
export const MeetupStatusSchema = z.enum(MEETUP_STATUSES).openapi('MeetupStatus');

/** Enum `meetup_join_rule_t`: group events only (rule 8: `verified_only` by default). */
export const MEETUP_JOIN_RULES = ['any_member', 'approve', 'verified_only'] as const;
export const MeetupJoinRuleSchema = z.enum(MEETUP_JOIN_RULES).openapi('MeetupJoinRule');

/** Enum `rsvp_status_t` (capacity counts `going` only, rule 8). */
export const RSVP_STATUSES = [
  'invited',
  'going',
  'maybe',
  'declined',
  'pending_approval',
  'waitlist',
  'cancelled',
] as const;
export const RsvpStatusSchema = z.enum(RSVP_STATUSES).openapi('RsvpStatus');

/** The answers a member gives on EV4 (§4.1 `POST /v1/meetups/{id}/rsvp`). */
export const RSVP_ANSWERS = ['going', 'maybe', 'declined'] as const;
export const RsvpAnswerSchema = z.enum(RSVP_ANSWERS).openapi('RsvpAnswer');

/** `meetup_time_proposals.status` CHECK. */
export const MEETUP_PROPOSAL_STATUSES = ['pending', 'accepted', 'declined', 'superseded'] as const;
export const MeetupProposalStatusSchema = z
  .enum(MEETUP_PROPOSAL_STATUSES)
  .openapi('MeetupProposalStatus');

/** `meetups.cancel_reason_code` CHECK (DDR A34). */
export const MEETUP_CANCEL_REASONS = [
  'unsafe_or_not_allowed',
  'venue_unavailable',
  'group_asked',
  'group_removed',
  'member_cancelled',
  'other',
] as const;
export const MeetupCancelReasonSchema = z.enum(MEETUP_CANCEL_REASONS).openapi('MeetupCancelReason');

/** `venues.category` CHECK. */
export const VENUE_CATEGORIES = [
  'cafe',
  'restaurant',
  'gallery',
  'park',
  'mall',
  'culture',
  'other_public',
] as const;
export const VenueCategorySchema = z.enum(VENUE_CATEGORIES).openapi('VenueCategory');

/** Enum `feeling_t` as EV6 asks it (all four values, `noshow` included; rule 22). */
export const MeetupFeelingSchema = z.enum(FEELINGS).openapi('MeetupFeeling');

/** Enum `trusted_status_t`. */
export const TRUSTED_STATUSES = ['waiting_opt_in', 'active', 'opted_out', 'removed'] as const;
export const TrustedStatusSchema = z.enum(TRUSTED_STATUSES).openapi('TrustedStatus');

/** `trusted_contacts.channel` CHECK (an `otp_channel_t` value, SMS or WhatsApp only). */
export const TRUSTED_CHANNELS = ['sms', 'whatsapp'] as const;
export const TrustedChannelSchema = z.enum(TRUSTED_CHANNELS).openapi('TrustedChannel');

/** Enum `checkin_status_t`. */
export const CHECKIN_STATUSES = [
  'scheduled',
  'due',
  'ok',
  'snoozed',
  'alerted',
  'escalated',
  'cancelled',
] as const;
export const CheckinStatusSchema = z.enum(CHECKIN_STATUSES).openapi('CheckinStatus');

/** `safety_checkins.response` CHECK (rules 10, 12). */
export const CHECKIN_RESPONSES = ['ok', 'need_help'] as const;
export const CheckinResponseSchema = z.enum(CHECKIN_RESPONSES).openapi('CheckinResponse');

/** Enum `escalation_kind_t`. */
export const ESCALATION_KINDS = [
  'missed_checkin',
  'need_help',
  'emergency_call',
  'urgent_report',
  'money_scam_pattern',
] as const;
export const EscalationKindSchema = z.enum(ESCALATION_KINDS).openapi('EscalationKind');

/** The kinds a member raises from EV5 or H2 (GAP-MOD13-04 as ruled, 15 Dec 2026). */
export const HELP_KINDS = ['need_help', 'emergency_call'] as const;
export const HelpKindSchema = z.enum(HELP_KINDS).openapi('HelpKind');

/** `safety_escalations.status` CHECK. */
export const ESCALATION_STATUSES = [
  'open',
  'acknowledged',
  'contacted_member',
  'contacted_authorities',
  'resolved',
  'false_alarm',
] as const;
export const EscalationStatusSchema = z.enum(ESCALATION_STATUSES).openapi('EscalationStatus');

/** `safety_escalations.outcome` CHECK. */
export const ESCALATION_OUTCOMES = [
  'member_safe',
  'member_unreachable',
  'handed_to_authorities',
  'false_alarm',
  'other',
] as const;
export const EscalationOutcomeSchema = z.enum(ESCALATION_OUTCOMES).openapi('EscalationOutcome');

/** `safety_escalation_updates.kind` CHECK (A15 timeline, rule 23). */
export const ESCALATION_UPDATE_KINDS = [
  'acknowledged',
  'contacted_member',
  'contacted_authorities',
  'note',
  'reveal_phone',
  'reveal_contact',
  'reveal_location',
  'resolved',
  'false_alarm',
] as const;
export const EscalationUpdateKindSchema = z
  .enum(ESCALATION_UPDATE_KINDS)
  .openapi('EscalationUpdateKind');

/** The timeline steps a `PATCH /escalations/:id` writes (TRX-026: one step per call; no reveals). */
export const ESCALATION_STEP_KINDS = [
  'contacted_member',
  'contacted_authorities',
  'note',
  'resolved',
  'false_alarm',
] as const;
export const EscalationStepKindSchema = z.enum(ESCALATION_STEP_KINDS).openapi('EscalationStepKind');

/** `safety_escalation_updates.outcome` CHECK (no `false_alarm`: that is its own step). */
export const ESCALATION_STEP_OUTCOMES = [
  'member_safe',
  'member_unreachable',
  'handed_to_authorities',
  'other',
] as const;
export const EscalationStepOutcomeSchema = z
  .enum(ESCALATION_STEP_OUTCOMES)
  .openapi('EscalationStepOutcome');

/** `safety_escalation_updates.contact_method` CHECK. */
export const ESCALATION_CONTACT_METHODS = [
  'phone_call',
  'sms',
  'whatsapp',
  'in_app',
  'other',
] as const;
export const EscalationContactMethodSchema = z
  .enum(ESCALATION_CONTACT_METHODS)
  .openapi('EscalationContactMethod');

/** What a reveal shows (A15, rule 24); each is its own audit event. */
export const ESCALATION_REVEAL_KINDS = ['member_phone', 'contact_phone', 'coarse_area'] as const;
export const EscalationRevealKindSchema = z
  .enum(ESCALATION_REVEAL_KINDS)
  .openapi('EscalationRevealKind');

// ---- Database ceilings (each enforced by a CHECK) ----

/** `meetups.title` 2–60 (0001 CHECK). */
export const MEETUP_TITLE_MIN = 2;
export const MEETUP_TITLE_MAX = 60;
/** `meetups.cost_note` ≤ 80 (0001 CHECK; rule 8: text only, no payment). */
export const MEETUP_COST_NOTE_MAX = 80;
/** `meetups.capacity` 2–500, group events only (0001 CHECK; rule 2). */
export const MEETUP_CAPACITY_MIN = 2;
export const MEETUP_CAPACITY_MAX = 500;
/** `meetups.cancel_note` ≤ 500 (0001 CHECK, DDR A34). */
export const MEETUP_CANCEL_NOTE_MAX = 500;
/** `safety_checkins.snooze_count` 0–6 (0001 CHECK); the live cap is `checkin.max_snoozes`. */
export const CHECKIN_SNOOZE_CEILING = 6;
/** `trusted_contacts.name` 1–60 (0001 CHECK). */
export const TRUSTED_NAME_MIN = 1;
export const TRUSTED_NAME_MAX = 60;
/** `trusted_contacts.relationship` ≤ 30 (0001 CHECK, DDR A57). */
export const TRUSTED_RELATIONSHIP_MAX = 30;
/** At most 3 live contacts (`trg_trusted_max`, 0001); the live cap is `trusted_contacts.max`. */
export const TRUSTED_CONTACTS_CEILING = 3;
/** `venues.name` 1–120 (0001 CHECK). */
export const VENUE_NAME_MIN = 1;
export const VENUE_NAME_MAX = 120;
/** `venues.busy_hours_note` ≤ 200 (0001 `ck_venues_busy_note`). */
export const VENUE_BUSY_NOTE_MAX = 200;
/** `safety_escalation_updates.authority_name` ≤ 120, `authority_reference` ≤ 80, `note` ≤ 2000. */
export const ESCALATION_AUTHORITY_NAME_MAX = 120;
export const ESCALATION_AUTHORITY_REFERENCE_MAX = 80;
export const ESCALATION_NOTE_MAX = 2000;

// ---- Shared pieces ----

/** A public place's point (never a member's: `CHECK (is_public_place)`). */
export const VenuePointSchema = z
  .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
  .openapi('VenuePoint');

/**
 * LG5's and A15's coarse area: two decimals, about 1 km (rule 20). Sent by the app on a check-in,
 * a snooze or a help press (P-1431, rule 11), it is snapped to that grid by the server before it is
 * kept: never trusted as precise.
 */
export const CoarseAreaSchema = z
  .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
  .openapi('CoarseArea');

export const MeetupIdParamsSchema = z.object({ id: z.uuid() }).openapi('MeetupIdParams');

const keysetPage = <T extends z.ZodType>(item: T, name: string) =>
  z.object({ items: z.array(item), next_cursor: CursorSchema.nullable() }).openapi(name);

const limitQuery = z.coerce.number().int().min(1).max(100).optional();
const flagQuery = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();
const at = z.iso.datetime({ offset: true });

// ---- Venues (EV2) ----

export const VenueSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    area: z.string().nullable(),
    category: VenueCategorySchema,
    busy_hours_note: z.string().nullable(),
    location: VenuePointSchema,
    /** From the caller's stored location, whole kilometres; null unless `near` was asked. */
    distance_km: z.number().int().nonnegative().nullable(),
  })
  .openapi('Venue');

export const VenuesQuerySchema = z
  .object({
    q: boundedText({ min: 1, max: VENUE_NAME_MAX }).optional(),
    category: VenueCategorySchema.optional(),
    /** Order by distance from the caller's stored location (no location is sent; GAP-MOD13-03). */
    near: flagQuery,
    cursor: CursorSchema.optional(),
    limit: limitQuery,
  })
  .openapi('VenuesQuery');

export const VenuesPageSchema = keysetPage(VenueSchema, 'VenuesPage');

// ---- Meet-ups (EV3, EV4, GC5) ----

export const MeetupRsvpSchema = z
  .object({
    user_id: z.uuid(),
    status: RsvpStatusSchema,
    added_to_calendar: z.boolean().openapi({
      description:
        "Whether this member added the date to their calendar. Always false for the other person's RSVP (P-1033).",
    }),
    responded_at: at.nullable().openapi({
      description: "When this member answered. Always null for the other person's RSVP (P-1033).",
    }),
  })
  .openapi('MeetupRsvp');

export const MeetupProposalSchema = z
  .object({
    id: z.uuid(),
    proposed_by: z.uuid(),
    starts_at: at,
    status: MeetupProposalStatusSchema,
    created_at: at,
  })
  .openapi('MeetupProposal');

/** The caller's own check-in (EV5). Never a location (rule 20). */
export const MeetupCheckinSchema = z
  .object({
    status: CheckinStatusSchema,
    due_at: at,
    respond_by: at,
    snooze_count: z.number().int().min(0).max(CHECKIN_SNOOZE_CEILING),
    responded_at: at.nullable(),
    response: CheckinResponseSchema.nullable(),
  })
  .openapi('MeetupCheckin');

export const MeetupSchema = z
  .object({
    id: z.uuid(),
    kind: MeetupKindSchema,
    title: z.string(),
    cost_note: z.string().nullable(),
    created_by: z.uuid(),
    conversation_id: z.uuid().nullable(),
    group_id: z.uuid().nullable(),
    venue: VenueSchema.omit({ distance_km: true }),
    starts_at: at,
    ends_at: at,
    capacity: z.number().int().min(MEETUP_CAPACITY_MIN).max(MEETUP_CAPACITY_MAX).nullable(),
    join_rule: MeetupJoinRuleSchema,
    status: MeetupStatusSchema,
    share_with_trusted: z.boolean().openapi({
      description:
        "The creator's choice to share the meet-up with their trusted contacts. False unless you are the creator (P-1033).",
    }),
    invite_expires_at: at.nullable(),
    cancelled_at: at.nullable(),
    cancel_reason_code: MeetupCancelReasonSchema.nullable(),
  })
  .openapi('Meetup');

/**
 * `GET /v1/meetups/{id}`: the meet-up with what EV4 and D13 show. A date lists both RSVPs; a group
 * event the counts and the caller's own RSVP (rule 8: `going` counts toward capacity), never a
 * member blocked with the caller (rule 19, 0142).
 */
export const MeetupDetailSchema = MeetupSchema.extend({
  rsvps: z.array(MeetupRsvpSchema),
  going_count: z.number().int().nonnegative(),
  maybe_count: z.number().int().nonnegative(),
  my_rsvp: MeetupRsvpSchema.nullable(),
  proposals: z.array(MeetupProposalSchema),
  my_checkin: MeetupCheckinSchema.nullable(),
}).openapi('MeetupDetail');

export const CreateMeetupRequestSchema = z
  .object({
    kind: MeetupKindSchema,
    title: boundedText({ min: MEETUP_TITLE_MIN, max: MEETUP_TITLE_MAX }),
    cost_note: boundedText({ max: MEETUP_COST_NOTE_MAX }).optional(),
    venue_id: z.uuid(),
    starts_at: at,
    /** Defaults to `starts_at` plus `meetup.default_duration_minutes` (rule 4). */
    ends_at: at.optional(),
    conversation_id: z.uuid().optional(),
    group_id: z.uuid().optional(),
    capacity: z.number().int().min(MEETUP_CAPACITY_MIN).max(MEETUP_CAPACITY_MAX).optional(),
    join_rule: MeetupJoinRuleSchema.optional(),
    share_with_trusted: z.boolean().default(true),
  })
  .strict()
  .refine(
    (b) =>
      b.kind === 'date'
        ? b.conversation_id !== undefined && b.group_id === undefined
        : b.group_id !== undefined && b.conversation_id === undefined,
    { message: 'a date names its conversation, a group event its group (rule 2)' },
  )
  .refine((b) => b.kind === 'group' || (b.capacity === undefined && b.join_rule === undefined), {
    message: 'capacity and join_rule are set only on group events (rule 2)',
  })
  .refine((b) => b.ends_at === undefined || Date.parse(b.ends_at) > Date.parse(b.starts_at), {
    message: 'ends_at is after starts_at (rule 4)',
  })
  .openapi('CreateMeetupRequest');

export const MeetupRsvpRequestSchema = z
  .object({ status: RsvpAnswerSchema, added_to_calendar: z.boolean().default(false) })
  .strict()
  .openapi('MeetupRsvpRequest');

export const MeetupRsvpResultSchema = z
  .object({ rsvp: MeetupRsvpSchema, meetup_status: MeetupStatusSchema })
  .openapi('MeetupRsvpResult');

export const MeetupProposalRequestSchema = z
  .object({ starts_at: at })
  .strict()
  .openapi('MeetupProposalRequest');

export const MeetupProposalResultSchema = z
  .object({ proposal: MeetupProposalSchema, meetup_status: MeetupStatusSchema })
  .openapi('MeetupProposalResult');

export const MeetupCancelRequestSchema = z
  .object({ reason: boundedText({ max: MEETUP_CANCEL_NOTE_MAX, multiline: true }).optional() })
  .strict()
  .openapi('MeetupCancelRequest');

export const MeetupCheckinRequestSchema = z
  .object({ response: CheckinResponseSchema, coarse_location: CoarseAreaSchema.optional() })
  .strict()
  .openapi('MeetupCheckinRequest');

/** P-1431: "Add 1 hour" may carry the member's coarse area; an empty body is as before. */
export const MeetupCheckinSnoozeRequestSchema = z
  .object({ coarse_location: CoarseAreaSchema.optional() })
  .strict()
  .openapi('MeetupCheckinSnoozeRequest');

export const MeetupFeedbackRequestSchema = z
  .object({ feeling: MeetupFeelingSchema })
  .strict()
  .openapi('MeetupFeedbackRequest');

// ---- Trusted contacts (LG4) ----

/** The member's own contact. The phone is the number the member entered. */
export const TrustedContactSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    phone: E164Schema,
    channel: TrustedChannelSchema,
    relationship: z.string().nullable(),
    status: TrustedStatusSchema,
    opted_in_at: at.nullable(),
    created_at: at,
  })
  .openapi('TrustedContact');

export const TrustedContactsSchema = z
  .object({ items: z.array(TrustedContactSchema).max(TRUSTED_CONTACTS_CEILING) })
  .openapi('TrustedContacts');

export const AddTrustedContactRequestSchema = z
  .object({
    name: boundedText({ min: TRUSTED_NAME_MIN, max: TRUSTED_NAME_MAX }),
    phone: E164Schema,
    channel: TrustedChannelSchema.default('whatsapp'),
    relationship: boundedText({ max: TRUSTED_RELATIONSHIP_MAX }).optional(),
  })
  .strict()
  .openapi('AddTrustedContactRequest');

export const TrustedContactIdParamsSchema = z
  .object({ id: z.uuid() })
  .openapi('TrustedContactIdParams');

// ---- Help (EV5 "I need help", H2) ----

/**
 * GAP-MOD13-04 as ruled (api-coordinator, 15 Dec 2026): no location while GAP-MOD13-03 is open.
 * `client_id` makes a double tap raise one escalation.
 */
export const SafetyHelpRequestSchema = z
  .object({
    kind: HelpKindSchema,
    meetup_id: z.uuid().optional(),
    client_id: z.uuid(),
    // P-1431 (rule 11): kept on the check-in of `meetup_id` only; ignored without one.
    coarse_location: CoarseAreaSchema.optional(),
  })
  .strict()
  .openapi('SafetyHelpRequest');

export const SafetyHelpResultSchema = z
  .object({ public_ref: z.string().regex(/^SE-\d+$/), status: EscalationStatusSchema })
  .openapi('SafetyHelpResult');

// ---- LG5, the trusted contact's page ----

export const ShareTokenParamsSchema = z
  .object({ token: z.string().min(1) })
  .openapi('ShareTokenParams');

/**
 * `GET /public/v1/share/{token}`: exactly what `meetup_share_view()` (0142) returns. `kind` is
 * `missed_checkin` once the member's check-in is alerted or escalated; only then are
 * `member_phone` and `coarse_area` (two decimals, about 1 km) set. Never chat content, the match's
 * phone, legal name or an exact location (rule 18; P-1030: `match.nickname`, `first_name` null). The emergency number of §4.1 is not returned by the
 * function (GAP-MOD13-14).
 */
export const PublicShareSchema = z
  .object({
    kind: z.enum(['date_shared', 'missed_checkin']),
    meetup: z.object({ title: z.string(), starts_at: at, ends_at: at }),
    venue: z.object({ name: z.string(), area: z.string().nullable(), location: VenuePointSchema }),
    // P-1030 (TRX-806): the match by nickname. `first_name` stays for compatibility and is always
    // null: a legal first name is never shown to a trusted contact.
    match: z.object({
      nickname: z.string().nullable(),
      first_name: z.string().nullable(),
      verified: z.boolean().nullable(),
    }),
    member_phone: E164Schema.nullable(),
    coarse_area: CoarseAreaSchema.nullable(),
    // P-1366 (GAP-MOD13-14, rule 21): the emergency number where help is needed, the venue's
    // country (the member's when the venue has none), shown whatever the check-in state, with the
    // country's code so the page can say whose number it is; null when there is none. `false`
    // makes the page say the number is unverified (always false with no number).
    emergency_country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .nullable(),
    emergency_number: z.string().nullable(),
    emergency_number_verified: z.boolean(),
  })
  .openapi('PublicShare');

// ---- Admin A15 (escalations) ----
// `safety.escalations` requires a reason (plan §3.1, [ADM App. A.3]): every desk write carries one.

export const AdminEscalationsQuerySchema = z
  .object({
    status: EscalationStatusSchema.optional(),
    kind: EscalationKindSchema.optional(),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    cursor: CursorSchema.optional(),
    limit: limitQuery,
  })
  .openapi('AdminEscalationsQuery');

export const AdminEscalationSchema = z
  .object({
    id: z.uuid(),
    public_ref: z.string(),
    user_id: z.uuid(),
    kind: EscalationKindSchema,
    status: EscalationStatusSchema,
    meetup_id: z.uuid().nullable(),
    checkin_id: z.uuid().nullable(),
    report_id: z.uuid().nullable(),
    assigned_admin_id: z.uuid().nullable(),
    contacts_notified_at: at.nullable(),
    acknowledged_at: at.nullable(),
    resolved_at: at.nullable(),
    outcome: EscalationOutcomeSchema.nullable(),
    created_at: at,
    /** The member (plan §3.2 queue columns, coordinator 15 Dec 2026): never a number or a place. */
    member: z.object({ nickname: z.string().nullable(), city: z.string().nullable() }),
    /** The meet-up, when the escalation names one: the venue (a public place) and the times. */
    meetup: z
      .object({
        venue_name: z.string().nullable(),
        area: z.string().nullable(),
        starts_at: at,
        ends_at: at,
      })
      .nullable(),
    /** The check-in, when the escalation names one. */
    checkin: z
      .object({ due_at: at, respond_by: at, snooze_count: z.number().int().min(0) })
      .nullable(),
    /** The member's trusted contacts: how many are active, and when they were alerted. No names. */
    contacts: z.object({ active: z.number().int().min(0), notified_at: at.nullable() }),
  })
  .openapi('AdminEscalation');

export const AdminEscalationsPageSchema = keysetPage(AdminEscalationSchema, 'AdminEscalationsPage');

export const AdminEscalationUpdateSchema = z
  .object({
    id: z.uuid(),
    admin_id: z.uuid().nullable(),
    kind: EscalationUpdateKindSchema,
    contact_method: EscalationContactMethodSchema.nullable(),
    authority_name: z.string().nullable(),
    contacted_at: at.nullable(),
    authority_reference: z.string().nullable(),
    outcome: EscalationStepOutcomeSchema.nullable(),
    note: z.string().nullable(),
    created_at: at,
  })
  .openapi('AdminEscalationUpdate');

/** A trusted contact on the desk (coordinator, 15 Dec 2026): the last four digits only. */
export const AdminEscalationContactSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    relationship: z.string().nullable(),
    channel: TrustedChannelSchema,
    status: TrustedStatusSchema,
    phone_last4: z.string().regex(/^[0-9]{4}$/),
    /** The newest message to or from the contact: "contact delivery failed" reads from it. */
    last_message: z
      .object({
        kind: z.enum(TRUSTED_MESSAGE_KINDS),
        direction: z.enum(TRUSTED_MESSAGE_DIRECTIONS),
        status: DeliveryStatusSchema,
        at,
      })
      .nullable(),
  })
  .openapi('AdminEscalationContact');

/**
 * `GET /escalations/:id` (TRX-026; coordinator, 15 Dec 2026): the escalation, its timeline and the
 * desk's cards. No full number and no location: those are reveals (rule 24). The member's last
 * four digits only once their check-in is alerted or escalated (0142's rule for the share page).
 */
export const AdminEscalationDetailSchema = AdminEscalationSchema.extend({
  timeline: z.array(AdminEscalationUpdateSchema),
  /** The other person on a date (profile link and verified state); null for a group event. */
  other_member: z
    .object({ id: z.uuid(), first_name: z.string().nullable(), verified: z.boolean() })
    .nullable(),
  /** The member's country's emergency number; null where none is set ("market not open"). */
  emergency: z.object({ number: z.string(), verified: z.boolean() }).nullable(),
  trusted_contacts: z.array(AdminEscalationContactSchema),
  member_phone_last4: z
    .string()
    .regex(/^[0-9]{4}$/)
    .nullable(),
  /** Whether a coarse area exists to reveal ("location not available" when false). */
  location_available: z.boolean(),
}).openapi('AdminEscalationDetail');

export const AdminEscalationIdParamsSchema = z
  .object({ id: z.uuid() })
  .openapi('AdminEscalationIdParams');

export const AdminEscalationAcknowledgeSchema = z
  .object({
    note: boundedText({ max: ESCALATION_NOTE_MAX, multiline: true }).optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminEscalationAcknowledge');

/**
 * `PATCH /escalations/:id` (TRX-026, GAP-MOD13-09): one timeline step. Authorities need who and
 * when; resolve needs an outcome and a note; a false alarm needs a note (rule 23; the update
 * table's CHECKs).
 */
export const AdminEscalationStepSchema = z
  .object({
    kind: EscalationStepKindSchema,
    note: boundedText({ min: 1, max: ESCALATION_NOTE_MAX, multiline: true }).optional(),
    contact_method: EscalationContactMethodSchema.optional(),
    authority_name: boundedText({ min: 1, max: ESCALATION_AUTHORITY_NAME_MAX }).optional(),
    contacted_at: at.optional(),
    authority_reference: boundedText({ max: ESCALATION_AUTHORITY_REFERENCE_MAX }).optional(),
    outcome: EscalationStepOutcomeSchema.optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .refine(
    (b) =>
      b.kind !== 'contacted_authorities' ||
      (b.authority_name !== undefined && b.contacted_at !== undefined),
    { message: 'contacting authorities names who and when (rule 23)' },
  )
  .refine((b) => !['resolved', 'false_alarm'].includes(b.kind) || b.note !== undefined, {
    message: 'resolving or marking a false alarm needs a note (rule 23)',
  })
  .refine((b) => b.kind !== 'resolved' || b.outcome !== undefined, {
    message: 'resolving names the outcome (rule 23)',
  })
  .refine((b) => b.kind !== 'note' || b.note !== undefined, { message: 'a note step has a note' })
  .openapi('AdminEscalationStep');

export const AdminEscalationAssignSchema = z
  .object({ admin_id: z.uuid(), reason: AdminReasonSchema })
  .strict()
  .openapi('AdminEscalationAssign');

/** `POST /escalations/:id/reveal` (rule 24): one kind per call, a reason always. */
export const AdminEscalationRevealRequestSchema = z
  .object({
    kind: EscalationRevealKindSchema,
    trusted_contact_id: z.uuid().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .refine((b) => (b.kind === 'contact_phone') === (b.trusted_contact_id !== undefined), {
    message: 'a contact reveal names the contact, and only it does',
  })
  .openapi('AdminEscalationRevealRequest');

/** What was revealed: a number, or the coarse area (two decimals), never a precise point. */
export const AdminEscalationRevealSchema = z
  .object({
    kind: EscalationRevealKindSchema,
    phone: E164Schema.nullable(),
    coarse_area: CoarseAreaSchema.nullable(),
  })
  .openapi('AdminEscalationReveal');

// ---- Admin A18 (group events, venues) ----

export const AdminMeetupEventsQuerySchema = z
  .object({
    when: z.enum(['upcoming', 'recent']).optional(),
    cursor: CursorSchema.optional(),
    limit: limitQuery,
  })
  .openapi('AdminMeetupEventsQuery');

/** Group events only: date meet-ups never appear here (rule 25). */
export const AdminMeetupEventSchema = MeetupSchema.omit({ conversation_id: true })
  .extend({ going_count: z.number().int().nonnegative() })
  .openapi('AdminMeetupEvent');

export const AdminMeetupEventsPageSchema = keysetPage(
  AdminMeetupEventSchema,
  'AdminMeetupEventsPage',
);

/** `POST /events/:id/cancel` (rule 26): a reason code, an optional note, the admin's reason. */
export const AdminMeetupEventCancelSchema = z
  .object({
    reason_code: MeetupCancelReasonSchema,
    note: boundedText({ max: MEETUP_CANCEL_NOTE_MAX, multiline: true }).optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminMeetupEventCancel');

export const AdminVenueSchema = VenueSchema.omit({ distance_km: true })
  .extend({
    google_place_id: z.string().nullable(),
    city_id: z.number().int().nullable(),
    tags: z.array(z.string()),
    is_active: z.boolean(),
    created_at: at,
    updated_at: at,
  })
  .openapi('AdminVenue');

export const AdminVenuesQuerySchema = z
  .object({
    q: boundedText({ min: 1, max: VENUE_NAME_MAX }).optional(),
    category: VenueCategorySchema.optional(),
    city_id: z.coerce.number().int().optional(),
    active: flagQuery,
    cursor: CursorSchema.optional(),
    limit: limitQuery,
  })
  .openapi('AdminVenuesQuery');

export const AdminVenuesPageSchema = keysetPage(AdminVenueSchema, 'AdminVenuesPage');

export const AdminVenueIdParamsSchema = z.object({ id: z.uuid() }).openapi('AdminVenueIdParams');

/** `POST /venues` (rule 27: always a public place; the contract has no such field). */
export const AdminVenueCreateSchema = z
  .object({
    name: boundedText({ min: VENUE_NAME_MIN, max: VENUE_NAME_MAX }),
    area: z.string().min(1).optional(),
    city_id: z.number().int().optional(),
    category: VenueCategorySchema,
    location: VenuePointSchema,
    busy_hours_note: boundedText({ max: VENUE_BUSY_NOTE_MAX }).optional(),
    google_place_id: z.string().min(1).optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminVenueCreate');

/** `PATCH /venues/:id`: any field; `is_active: false` deactivates (its own audit event). */
export const AdminVenuePatchSchema = z
  .object({
    name: boundedText({ min: VENUE_NAME_MIN, max: VENUE_NAME_MAX }).optional(),
    area: z.string().min(1).nullable().optional(),
    city_id: z.number().int().nullable().optional(),
    category: VenueCategorySchema.optional(),
    location: VenuePointSchema.optional(),
    busy_hours_note: boundedText({ max: VENUE_BUSY_NOTE_MAX }).nullable().optional(),
    is_active: z.boolean().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminVenuePatch');

/** `POST /venues/import`: a Google Places lookup by place id (name, area, location filled in). */
export const AdminVenueImportSchema = z
  .object({ google_place_id: z.string().min(1), reason: AdminReasonSchema })
  .strict()
  .openapi('AdminVenueImport');

// ---- Admin events (SSE, `/admin/v1/stream`) ----

/** `escalation.created` and `escalation.updated` (plan §4.2; ADM A15): the row, no location or phone. */
export const EscalationEventSchema = z
  .object({
    type: z.enum(['escalation.created', 'escalation.updated']),
    data: AdminEscalationSchema,
  })
  .openapi('EscalationEvent');

// ---- Server events (TRX-034; P-1365, GAP-MOD13-11) ----
// Ids and a status only: what each recipient's own read of the meet-up or contact already shows.

/** A meet-up's status changed; sent to each member who can still read it. */
export const MEETUP_UPDATED_EVENT = 'meetup.updated';
export const MeetupUpdatedDataSchema = z.strictObject({
  meetup_id: z.uuid(),
  status: MeetupStatusSchema,
});

/** A trusted contact's status changed; sent to the member whose contact it is. */
export const TRUSTED_CONTACT_UPDATED_EVENT = 'trusted_contact.updated';
export const TrustedContactUpdatedDataSchema = z.strictObject({
  id: z.uuid(),
  status: TrustedStatusSchema,
});

/** Server-to-client events this module publishes, by name. */
export const MEETUPS_SERVER_EVENTS = {
  [MEETUP_UPDATED_EVENT]: MeetupUpdatedDataSchema,
  [TRUSTED_CONTACT_UPDATED_EVENT]: TrustedContactUpdatedDataSchema,
} as const;

import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  AddTrustedContactRequestSchema,
  CreateMeetupRequestSchema,
  MeetupCancelRequestSchema,
  MeetupCheckinRequestSchema,
  MeetupCheckinSchema,
  MeetupCheckinSnoozeRequestSchema,
  MeetupDetailSchema,
  MeetupFeedbackRequestSchema,
  MeetupIdParamsSchema,
  MeetupProposalRequestSchema,
  MeetupProposalResultSchema,
  MeetupRsvpRequestSchema,
  MeetupRsvpResultSchema,
  MeetupSchema,
  PublicShareSchema,
  SafetyHelpRequestSchema,
  SafetyHelpResultSchema,
  ShareTokenParamsSchema,
  TrustedContactIdParamsSchema,
  TrustedContactSchema,
  TrustedContactsSchema,
  VenuesPageSchema,
  VenuesQuerySchema,
} from '../schemas/meetups';
import {
  MEMBER_TOKEN_SECURITY,
  NO_AUTH,
  problemResponses,
  RATE_LIMIT_POLICY_EXTENSION,
} from './operation';
import { memberGuardProblems } from './member-guard';

// Meet-ups and personal safety on the member surface `/v1` and the trusted contact's page on
// `/public/v1` (MOD-13-API-01, P-0548; MOD-13 plan §4.1; TR §8.2 with TRX-034, TRX-037; TRX-333).
// Every route is registered in the API's OpenAPI document before its handler exists (`apps/api`
// `surfaces/docs-only.ts`, `x-1mm-status: not-built`) and answers 404 until its handler task
// (MOD-13-API-02 to -07) mounts it. Each route's problems are those of its §4.1 row plus the
// session codes, `validation` where it takes input, `not_found` where it names a resource and
// `rate_limited`; only registered codes are used (1MM-STD-13 §4). The trusted-contact adds, the
// help request and the share read carry 0141's policies (GAP-MOD13-07); the rest the default.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const route = (policy: string | null) => ({
  tags: ['Meet-ups'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: policy,
});
const IDEMPOTENCY = [
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];

export const venuesSearchRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/venues',
  summary: 'Public places to meet (EV2)',
  description:
    "Active venues only (rule 1): name, area, category, busy-hours note and the place's point (a public place, never a member's). `q` searches names, `category` filters, `near=true` orders by the distance from the caller's stored location and gives it in whole kilometres; no location is sent (GAP-MOD13-03 open).",
  request: { query: VenuesQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'rate_limited'),
    200: { description: 'One page.', content: body(VenuesPageSchema) },
  },
});

export const meetupCreateRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/meetups',
  summary: 'Plan a date or a group event (EV3, GC5)',
  description:
    'A date by a participant of an open conversation, a group event by the group’s owner or an admin (rule 3; its pinned card is a post, so they also need `groups.post`, as to post there: 403 `entitlement`, upsell D15 Premium, for an owner or admin whose plan lapsed, DEC-031), always at an active venue (rule 1; 422 `validation` otherwise). A date starts `proposed` with `invite_expires_at` from `meetup.invite_expiry_hours` and posts a `date_invite` message (rule 5); a group event starts `scheduled`. 409 `illegal_state` while the conversation already has an open invite, and for a conversation that is not live: unmatched, closed, read-only, hidden, or a blocked pair (MOD-09 rule 12: a block is never told; rule 29 still holds, no date is planned). A group event posts its pinned card in the same transaction (TRX-1062), and a refusal of the card is the request’s, with neither written: 404 when the creator cannot reach the group’s room (a block with its owner), 403 `group_role_required` when their membership ended, or 409 `group_paused` when the group was paused, after the meet-up’s checks and before its card.',
  request: { headers: IdempotencyHeadersSchema, body: json(CreateMeetupRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'rate_limited',
      'not_found',
      'permission',
      'entitlement',
      'group_role_required',
      'restricted',
      'illegal_state',
      'group_paused',
      ...IDEMPOTENCY,
    ),
    201: { description: 'The new meet-up.', content: body(MeetupSchema) },
  },
});

export const meetupDetailRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/meetups/{id}',
  summary: 'A meet-up (EV4, D13)',
  description:
    'For a participant or a member of the group (0142): the meet-up, its venue, the RSVPs of a date or the counts and the caller’s RSVP of a group event (never a member blocked with the caller, rule 19), the proposals, and the caller’s own check-in, never anyone’s location. 404 otherwise.',
  request: { params: MeetupIdParamsSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found', 'rate_limited'),
    200: { description: 'The meet-up.', content: body(MeetupDetailSchema) },
  },
});

export const meetupRsvpRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/meetups/{id}/rsvp',
  summary: 'Answer an invite (EV4)',
  description:
    'Going, maybe or declined, and whether the member added it to the device calendar (rule 7). A date’s invitee accepting starts both check-ins (rule 9) and, when chosen, the trusted-contact shares (rule 16); a group member per the join rule (rule 8). One row per member (safe to repeat). 409 `illegal_state` when cancelled or full; 410 `expired` after the invite expired.',
  request: { params: MeetupIdParamsSchema, body: json(MeetupRsvpRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'not_found',
      'rate_limited',
      'permission',
      'verification_required',
      'illegal_state',
      'expired',
    ),
    200: { description: 'The RSVP and the meet-up status.', content: body(MeetupRsvpResultSchema) },
  },
});

export const meetupProposalRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/meetups/{id}/proposals',
  summary: 'Suggest another time (EV4)',
  description:
    'Either participant of a date; the meet-up becomes `new_time_suggested` (rule 6). 409 `illegal_state` when it is not open; 422 `validation` for a past time.',
  request: { params: MeetupIdParamsSchema, body: json(MeetupProposalRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'not_found',
      'rate_limited',
      'illegal_state',
    ),
    201: { description: 'The proposal.', content: body(MeetupProposalResultSchema) },
  },
});

export const meetupCancelRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/meetups/{id}/cancel',
  summary: 'Cancel a meet-up',
  description:
    'The creator or either participant of a date; the creator or a group owner or admin of a group event. Check-ins become `cancelled` (rule 9). Safe to repeat; 409 `illegal_state` after the end.',
  request: { params: MeetupIdParamsSchema, body: json(MeetupCancelRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'not_found',
      'rate_limited',
      'permission',
      'illegal_state',
    ),
    200: { description: 'The cancelled meet-up.', content: body(MeetupSchema) },
  },
});

export const meetupCheckinRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/meetups/{id}/checkin',
  summary: 'Answer the safety check-in (EV5)',
  description:
    '`ok` closes the check-in (rule 10) and clears any coarse location kept on it; `need_help` raises a `need_help` escalation at once (rule 12). Optional `coarse_location`: snapped to about 1 km by the server and kept on this check-in only, shown to trusted contacts once it is alerted (rule 11, P-1431). Once only: 409 `illegal_state` when already answered or cancelled.',
  request: { params: MeetupIdParamsSchema, body: json(MeetupCheckinRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'not_found',
      'rate_limited',
      'illegal_state',
    ),
    200: { description: 'The check-in.', content: body(MeetupCheckinSchema) },
  },
});

export const meetupCheckinSnoozeRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/meetups/{id}/checkin/snooze',
  summary: '"Add 1 hour" (EV5)',
  description:
    'Moves `due_at` and `respond_by` by `checkin.snooze_minutes` and counts one snooze, up to `checkin.max_snoozes` (rule 10). Optional `coarse_location`, as for the answer (P-1431). 409 `illegal_state` at the limit or once alerted.',
  request: {
    params: MeetupIdParamsSchema,
    body: {
      content: { 'application/json': { schema: MeetupCheckinSnoozeRequestSchema } },
      required: false,
    },
  },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found', 'rate_limited', 'illegal_state'),
    200: { description: 'The moved check-in.', content: body(MeetupCheckinSchema) },
  },
});

export const meetupFeedbackRoute = createRoute({
  ...route(null),
  method: 'post',
  path: '/meetups/{id}/feedback',
  summary: '"How was it?" (EV6)',
  description:
    'A participant, after the end, once (409 `illegal_state` before the end or when given). Private: `noshow` and `bad` become trust signals against the other participant (rule 22).',
  request: { params: MeetupIdParamsSchema, body: json(MeetupFeedbackRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'not_found',
      'rate_limited',
      'illegal_state',
    ),
    204: { description: 'Recorded.' },
  },
});

export const trustedContactsListRoute = createRoute({
  ...route(null),
  method: 'get',
  path: '/me/trusted-contacts',
  summary: 'Trusted contacts (LG4)',
  description: 'The caller’s live contacts with their status (Active, or Waiting for yes).',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'rate_limited'),
    200: { description: 'The contacts.', content: body(TrustedContactsSchema) },
  },
});

export const trustedContactAddRoute = createRoute({
  ...route('trusted_contacts.add'),
  method: 'post',
  path: '/me/trusted-contacts',
  summary: 'Add a trusted contact (LG4)',
  description:
    'Starts `waiting_opt_in` and queues exactly one opt-in message (rule 14). At most `trusted_contacts.max` live contacts and no duplicate number (rule 13): 409 `illegal_state`; 422 `validation` for an invalid number or the member’s own; 404 `not_found` if the new contact is removed before it is read back (GAP-MOD13-23).',
  request: { body: json(AddTrustedContactRequestSchema) },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'rate_limited',
      'illegal_state',
      'not_found',
    ),
    201: { description: 'The new contact.', content: body(TrustedContactSchema) },
  },
});

export const trustedContactRemoveRoute = createRoute({
  ...route(null),
  method: 'delete',
  path: '/me/trusted-contacts/{id}',
  summary: 'Remove a trusted contact (LG4)',
  description:
    'TRX-037 replaces the id-less route. The contact’s live share links are revoked. Safe to repeat; 404 for another member’s contact.',
  request: { params: TrustedContactIdParamsSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found', 'rate_limited'),
    204: { description: 'Removed.' },
  },
});

export const safetyHelpRoute = createRoute({
  ...route('safety.help'),
  method: 'post',
  path: '/safety/help',
  summary: '"I need help" (EV5, H2)',
  description:
    'Raises a `need_help` or `emergency_call` escalation at once (rule 12; GAP-MOD13-04 as ruled). The same `client_id` raises one escalation. Over `safety.help` the request is still accepted and merged into the open escalation (0141). No location is taken (GAP-MOD13-03 open).',
  request: { body: json(SafetyHelpRequestSchema) },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'not_found', 'rate_limited'),
    201: { description: 'The escalation’s reference.', content: body(SafetyHelpResultSchema) },
  },
});

/** The member routes, in the order of plan §4.1 (registered docs-only until mounted). */
export const MEETUP_MEMBER_ROUTES = [
  venuesSearchRoute,
  meetupCreateRoute,
  meetupDetailRoute,
  meetupRsvpRoute,
  meetupProposalRoute,
  meetupCancelRoute,
  meetupCheckinRoute,
  meetupCheckinSnoozeRoute,
  meetupFeedbackRoute,
  trustedContactsListRoute,
  trustedContactAddRoute,
  trustedContactRemoveRoute,
  safetyHelpRoute,
] as const;

export const publicShareRoute = createRoute({
  method: 'get',
  path: '/share/{token}',
  tags: ['Website'],
  summary: 'The trusted contact’s page (LG5)',
  description:
    'No login: the token is the key, and only its SHA-256 hash is looked up (rule 16), through `meetup_share_view()` (0142). Exactly what that function returns: the time, the place and the match’s verified card; after a missed check-in also the member’s number and the coarse area (two decimals, about 1 km). One 404 for an unknown, expired or revoked token (rule 19); `Cache-Control: no-store`. A view is counted by `meetup_share_viewed()`. Since 0365 (P-1366, rule 21), whatever the check-in state: the emergency number of the venue’s country (the member’s when the venue has none) from `countries`, that country’s code and whether the number is verified; null when there is none. 503 `dependency_unavailable` while the page service is not configured (GAP-MOD13-24).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'share.read',
  request: { params: ShareTokenParamsSchema },
  responses: {
    ...problemResponses('not_found', 'rate_limited', 'dependency_unavailable'),
    200: { description: 'The page.', content: body(PublicShareSchema) },
  },
});

/** The public routes (registered docs-only until mounted). */
export const MEETUP_PUBLIC_ROUTES = [publicShareRoute] as const;

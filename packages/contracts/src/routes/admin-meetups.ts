import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  AdminEscalationAcknowledgeSchema,
  AdminEscalationAssignSchema,
  AdminEscalationDetailSchema,
  AdminEscalationIdParamsSchema,
  AdminEscalationRevealRequestSchema,
  AdminEscalationRevealSchema,
  AdminEscalationSchema,
  AdminEscalationsPageSchema,
  AdminEscalationsQuerySchema,
  AdminEscalationStepSchema,
  AdminMeetupEventCancelSchema,
  AdminMeetupEventSchema,
  AdminMeetupEventsPageSchema,
  AdminMeetupEventsQuerySchema,
  AdminVenueCreateSchema,
  AdminVenueIdParamsSchema,
  AdminVenueImportSchema,
  AdminVenuePatchSchema,
  AdminVenueSchema,
  AdminVenuesPageSchema,
  AdminVenuesQuerySchema,
  MeetupIdParamsSchema,
} from '../schemas/meetups';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1` A15 safety escalations and A18 group events and venues (MOD-13-API-01, P-0548;
// MOD-13 plan §4.1 admin table, §5; TR §7 with TRX-026; TRX-333). Scope applies (country and
// city); an escalation or event outside the admin's scope is 404. Every write takes an
// Idempotency-Key and a reason (`safety.escalations` and `venues.manage` require one; an event
// cancel is "+ reason") and writes its audit event. No route returns a precise location: a reveal
// gives a number or the coarse area (rule 24). Each joins the admin OpenAPI document when its
// handler task mounts it with its App. E row (the P-0533 ruling, api-coordinator 15 Dec 2026:
// MOD-01's admin gates walk every admin operation): A15 by MOD-13-API-09, A18's events and venues
// by MOD-13-API-10a (P-0849). `POST /venues/import` waits for the Places key (GAP-MOD13-30).

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
] as const satisfies readonly ProblemCode[];
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const base = (permission: string, tag: string) => ({
  tags: [tag],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const desk = base('safety.escalations', 'Admin safety desk');
const events = base('groups.moderate', 'Admin group events');
const venues = base('venues.manage', 'Admin venues');
const escalation = {
  200: { description: 'The escalation.', content: body(AdminEscalationSchema) },
};

export const adminEscalationsListRoute = createRoute({
  ...desk,
  method: 'get',
  path: '/escalations',
  summary: 'The A15 queue',
  description: 'Open and acknowledged first, oldest first (plan §3.2), within the admin’s scope.',
  request: { query: AdminEscalationsQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'One page.', content: body(AdminEscalationsPageSchema) },
  },
});

export const adminEscalationDetailRoute = createRoute({
  ...desk,
  method: 'get',
  path: '/escalations/{id}',
  summary: 'An escalation with its timeline (TRX-026)',
  description:
    'No phone number and no location: those are reveals. Each open writes one `member.view` audit row per member shown (the member and, on a date, the other member; P-1042).',
  request: { params: AdminEscalationIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: { description: 'The escalation.', content: body(AdminEscalationDetailSchema) },
  },
});

export const adminEscalationAcknowledgeRoute = createRoute({
  ...desk,
  method: 'post',
  path: '/escalations/{id}/acknowledge',
  summary: 'Acknowledge',
  description:
    'Sets `acknowledged_at` and appends `acknowledged` (audit `escalation.acknowledge`). 409 `illegal_state` once resolved.',
  request: {
    params: AdminEscalationIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminEscalationAcknowledgeSchema),
  },
  responses: { ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'), ...escalation },
});

export const adminEscalationStepRoute = createRoute({
  ...desk,
  method: 'patch',
  path: '/escalations/{id}',
  summary: 'One timeline step (A15)',
  description:
    'Contacted the member, contacted authorities (who and when), a note, resolve (outcome and note) or false alarm (note); each appends one immutable update row (rule 23; audit `escalation.status.update` or `escalation.note.add`). `safety_escalations.notes` is not written (TRX-026). 409 `illegal_state` once resolved or a false alarm.',
  request: {
    params: AdminEscalationIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminEscalationStepSchema),
  },
  responses: { ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'), ...escalation },
});

export const adminEscalationAssignRoute = createRoute({
  ...desk,
  method: 'post',
  path: '/escalations/{id}/assign',
  summary: 'Assign to an admin',
  description: 'Sets `assigned_admin_id` (audit `escalation.assign`).',
  request: {
    params: AdminEscalationIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminEscalationAssignSchema),
  },
  responses: { ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'), ...escalation },
});

export const adminEscalationRevealRoute = createRoute({
  ...desk,
  method: 'post',
  path: '/escalations/{id}/reveal',
  summary: 'Reveal a number or the coarse area (A15)',
  description:
    'With a reason: the member’s number, one contact’s number, or the coarse area (two decimals), never a precise point. A number (`member_phone`, `contact_phone`) also needs `users.pii.read` and a step-up within the window (403 `permission` or `reauth_required`), and that permission’s scope must cover the member (404 outside it; STD-11 THR-55, P-1042); the coarse area needs neither. Audited per kind (`escalation.member_phone.reveal`, `escalation.contact.reveal`, `escalation.location.reveal`) and appends a reveal row (rule 24). 409 `illegal_state` once resolved or a false alarm.',
  request: {
    params: AdminEscalationIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminEscalationRevealRequestSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: { description: 'What was revealed.', content: body(AdminEscalationRevealSchema) },
  },
});

export const adminMeetupEventsListRoute = createRoute({
  ...events,
  method: 'get',
  path: '/events',
  summary: 'Group events (A18)',
  description: 'Upcoming and recent group meet-ups; dates never appear (rule 25).',
  request: { query: AdminMeetupEventsQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'One page.', content: body(AdminMeetupEventsPageSchema) },
  },
});

export const adminMeetupEventCancelRoute = createRoute({
  ...events,
  method: 'post',
  path: '/events/{id}/cancel',
  summary: 'Cancel a group event (A18)',
  description:
    'Stores `cancelled_by_kind = admin`, the admin, a reason code and an optional note, and notifies the members (rule 26; audit `event.cancel`). 404 for a date. 409 `illegal_state` once ended or cancelled.',
  request: {
    params: MeetupIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminMeetupEventCancelSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: { description: 'The cancelled event.', content: body(AdminMeetupEventSchema) },
  },
});

export const adminVenuesListRoute = createRoute({
  ...venues,
  method: 'get',
  path: '/venues',
  summary: 'Venues (A18)',
  description: 'Active and inactive venues; search, category, city, active filters.',
  request: { query: AdminVenuesQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'One page.', content: body(AdminVenuesPageSchema) },
  },
});

export const adminVenueDetailRoute = createRoute({
  ...venues,
  method: 'get',
  path: '/venues/{id}',
  summary: 'A venue (TRX-026)',
  request: { params: AdminVenueIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: { description: 'The venue, with its `ETag`.', content: body(AdminVenueSchema) },
  },
});

export const adminVenueCreateRoute = createRoute({
  ...venues,
  method: 'post',
  path: '/venues',
  summary: 'Add a venue (A18)',
  description:
    'Always a public place: the contract has no field to say otherwise (rule 27; audit `venue.create`).',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminVenueCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: { description: 'The venue, with its `ETag`.', content: body(AdminVenueSchema) },
  },
});

export const adminVenuePatchRoute = createRoute({
  ...venues,
  method: 'patch',
  path: '/venues/{id}',
  summary: 'Edit or deactivate a venue (A18)',
  description:
    '`is_active: false` deactivates (audit `venue.deactivate`); any other change is `venue.update`. Never `is_public_place` (rule 27). `If-Match` carries the `ETag` of the read: 428 without it, 412 when the venue changed since.',
  request: {
    params: AdminVenueIdParamsSchema,
    headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
    body: json(AdminVenuePatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'precondition_required', 'precondition_failed'),
    200: { description: 'The venue, with its new `ETag`.', content: body(AdminVenueSchema) },
  },
});

export const adminVenueImportRoute = createRoute({
  ...venues,
  method: 'post',
  path: '/venues/import',
  summary: 'Import from Google Places (A18)',
  description:
    'Looks up a place id and fills name, area and location; the venue is a public place (rule 27). `provider_error` or `provider_timeout` when Places fails.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminVenueImportSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'provider_error', 'provider_timeout'),
    201: { description: 'The venue.', content: body(AdminVenueSchema) },
  },
});

/** The A15 and A18 routes of MOD-13, in the package only until their handler tasks register them. */
export const MEETUP_ADMIN_ROUTES = [
  adminEscalationsListRoute,
  adminEscalationDetailRoute,
  adminEscalationAcknowledgeRoute,
  adminEscalationStepRoute,
  adminEscalationAssignRoute,
  adminEscalationRevealRoute,
  adminMeetupEventsListRoute,
  adminMeetupEventCancelRoute,
  adminVenuesListRoute,
  adminVenueDetailRoute,
  adminVenueCreateRoute,
  adminVenuePatchRoute,
  adminVenueImportRoute,
] as const;

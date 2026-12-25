import { createRoute, z } from '@hono/zod-openapi';
import {
  AdminSupportEscalationSchema,
  AdminSupportMergeSchema,
  AdminSupportMessageSchema,
  AdminSupportPatchSchema,
  AdminSupportQueueQuerySchema,
  AdminSupportQueueSchema,
  AdminSupportReplySchema,
  AdminSupportTicketDetailSchema,
  AdminSupportTicketSchema,
} from '../schemas/admin-support';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1/support/tickets` (MOD-14-API-03, P-0546; ADM A27; MOD-14 plan §4.1; TRX-331). Who may
// call each route and see which ticket (rule 10, P-0641, TRX-425): `ACCESS`.

const TAG = 'Admin support';
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const ID = z.object({ id: z.uuid() });
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const IDEMPOTENCY = [
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const;
/** The access rule, on every route's description (P-0641; GAP-MOD14-53, -54). */
const ACCESS =
  ' Access: `support.tickets`, or `cases.read` for safety-channel tickets only. A ticket on ' +
  'channel `safety` is seen only under `cases.read` in a scope covering it (global, or the ' +
  'member’s country; a contact’s is global-only; a city or queue grant covers none), by that ' +
  'scope alone: `support.tickets` and its scope neither narrow nor widen it. Any other ticket is ' +
  'seen only under `support.tickets` in a scope covering it. A ticket the admin may not see ' +
  'is left out of the queue and answers 404 on every route, as a missing one; an admin holding ' +
  'neither permission is refused with 403 `permission` (`support.tickets`).';
const common = {
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'support.tickets',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminSupportQueueRoute = createRoute({
  ...common,
  method: 'get',
  path: '/support/tickets',
  summary: 'The support inbox',
  description:
    'Tickets within the admin’s `support.tickets` scope (the member’s country), highest priority ' +
    'then oldest first (rule 12); by status, assignee, channel or priority.' +
    ACCESS,
  request: { query: AdminSupportQueueQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page.', content: body(AdminSupportQueueSchema) },
  },
});

export const adminSupportTicketRoute = createRoute({
  ...common,
  method: 'get',
  path: '/support/tickets/{id}',
  summary: 'A ticket and its conversation',
  description:
    'Notes included, for staff. 404 outside scope. `ETag` names the version a PATCH sends.' +
    ACCESS,
  request: { params: ID },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The ticket.', content: body(AdminSupportTicketDetailSchema) },
  },
});

export const adminSupportReplyRoute = createRoute({
  ...common,
  method: 'post',
  path: '/support/tickets/{id}/messages',
  summary: 'Reply to the member',
  description:
    'Sent as the agent’s display name (rule 7); the first reply sets `first_response_at` (rule 4) ' +
    'and the ticket then waits for the member (rule 8). The member is told: `support.message.new` ' +
    'and N30. A closed or merged ticket answers 409 `ticket_closed`.' +
    ACCESS,
  request: {
    headers: IdempotencyHeadersSchema,
    params: ID,
    body: { content: body(AdminSupportReplySchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'validation',
      'not_found',
      'ticket_closed',
      ...IDEMPOTENCY,
    ),
    201: { description: 'The reply.', content: body(AdminSupportMessageSchema) },
  },
});

export const adminSupportNoteRoute = createRoute({
  ...common,
  method: 'post',
  path: '/support/tickets/{id}/notes',
  summary: 'Add an internal note',
  description: 'Staff only: never shown or sent to the member (rule 5).' + ACCESS,
  request: {
    headers: IdempotencyHeadersSchema,
    params: ID,
    body: { content: body(AdminSupportReplySchema), required: true },
  },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found', ...IDEMPOTENCY),
    201: { description: 'The note.', content: body(AdminSupportMessageSchema) },
  },
});

export const adminSupportPatchRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/support/tickets/{id}',
  summary: 'Change a ticket',
  description:
    'Status, priority, assignee (an active admin who could open the ticket: `cases.read` in a ' +
    'scope covering a safety ticket, with or without `support.tickets`; `support.tickets` in a ' +
    'scope covering any other; or null; otherwise 422 `not_allowed` on `assigned_admin_id`) and ' +
    'topic, with ' +
    '`If-Match` (412 when another change came first). Solving sets `solved_at`. An ' +
    '`Idempotency-Key` too (P-0994): a retry with the same key returns the first answer, even ' +
    'though its `If-Match` is stale by then.' +
    ACCESS,
  request: {
    params: ID,
    headers: IdempotencyHeadersSchema.extend({ 'if-match': z.string().optional() }),
    body: { content: body(AdminSupportPatchSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'validation',
      'not_found',
      'precondition_required',
      'precondition_failed',
      ...IDEMPOTENCY,
    ),
    200: { description: 'The ticket.', content: body(AdminSupportTicketSchema) },
  },
});

export const adminSupportMergeRoute = createRoute({
  ...common,
  method: 'post',
  path: '/support/tickets/{id}/merge',
  summary: 'Merge into another ticket',
  description:
    'Rule 9: the same member, never into itself; this ticket closes with `merged_into_id` set. ' +
    '409 `ticket_closed` when either ticket is already merged or the target is closed.' +
    ACCESS,
  request: {
    headers: IdempotencyHeadersSchema,
    params: ID,
    body: { content: body(AdminSupportMergeSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'validation',
      'not_found',
      'ticket_closed',
      ...IDEMPOTENCY,
    ),
    200: { description: 'The target ticket.', content: body(AdminSupportTicketSchema) },
  },
});

export const adminSupportEscalateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/support/tickets/{id}/escalate',
  summary: 'Escalate to trust and safety',
  description:
    "Opens or reuses the member's trust-and-safety case for this ticket (rule 10; one case per " +
    'ticket), reopening a closed one. Each escalation is audited; the ticket is unchanged.' +
    ACCESS,
  request: { headers: IdempotencyHeadersSchema, params: ID },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'validation',
      'not_found',
      'dependency_unavailable',
      ...IDEMPOTENCY,
    ),
    201: { description: 'The case reference.', content: body(AdminSupportEscalationSchema) },
  },
});

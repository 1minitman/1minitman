import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminBroadcastCancelSchema,
  AdminBroadcastCreateSchema,
  AdminBroadcastIdParamsSchema,
  AdminBroadcastListQuerySchema,
  AdminBroadcastPageSchema,
  AdminBroadcastPatchSchema,
  AdminBroadcastScheduleSchema,
  AdminBroadcastSchema,
} from '../schemas/broadcasts';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Admin broadcasts (MOD-11-API-05a; plan §4, [ADM A26], rules 15–17; GAP-MOD11-27 to -35).
// Drafts, estimates and reads take `notifications.templates`; scheduling (through a second
// admin's approval) and cancelling take `notifications.broadcast`. Every write takes an
// `Idempotency-Key` and a reason.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'dependency_unavailable',
] as const;
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'validation',
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const TAG = 'Admin notifications: broadcasts';
const common = {
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const drafts = { ...common, [ADMIN_PERMISSION_EXTENSION]: 'notifications.templates' };
const sends = { ...common, [ADMIN_PERMISSION_EXTENSION]: 'notifications.broadcast' };
const withKey = { headers: IdempotencyHeadersSchema };

export const adminBroadcastListRoute = createRoute({
  ...drafts,
  method: 'get',
  path: '/broadcasts',
  summary: 'Broadcasts',
  description: 'Newest first, optionally by status.',
  request: { query: AdminBroadcastListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of broadcasts.', content: body(AdminBroadcastPageSchema) },
  },
});

export const adminBroadcastGetRoute = createRoute({
  ...drafts,
  method: 'get',
  path: '/broadcasts/{id}',
  summary: 'One broadcast',
  request: { params: AdminBroadcastIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The broadcast.', content: body(AdminBroadcastSchema) },
  },
});

const SOURCE_RULES =
  'A template or content, never both (content covers exactly the chosen channels, `en` required). The category must exist and is never `security`; a transactional category takes a template only, and a template must belong to the category (rule 17, GAP-MOD11-30). Channels are push, e-mail and in-app (GAP-MOD11-29).';

export const adminBroadcastCreateRoute = createRoute({
  ...drafts,
  method: 'post',
  path: '/broadcasts',
  summary: 'Write a broadcast draft',
  description: `A new draft. ${SOURCE_RULES}`,
  request: { ...withKey, body: json(AdminBroadcastCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: { description: 'The draft.', content: body(AdminBroadcastSchema) },
  },
});

export const adminBroadcastPatchRoute = createRoute({
  ...drafts,
  method: 'patch',
  path: '/broadcasts/{id}',
  summary: 'Change a broadcast draft',
  description: `Only a draft changes (409 \`illegal_state\` otherwise), at the version read (\`If-Match\` with its \`ETag\`; 412 when another edit came first); the change clears the estimate. ${SOURCE_RULES}`,
  request: {
    params: AdminBroadcastIdParamsSchema,
    headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
    body: json(AdminBroadcastPatchSchema),
  },
  responses: {
    ...problemResponses(
      ...WRITE_PROBLEMS,
      'illegal_state',
      'precondition_required',
      'precondition_failed',
    ),
    200: { description: 'The changed draft.', content: body(AdminBroadcastSchema) },
  },
});

export const adminBroadcastEstimateRoute = createRoute({
  ...drafts,
  method: 'post',
  path: '/broadcasts/{id}/estimate',
  summary: 'Estimate a draft’s reach',
  description:
    'Counts the members and recipients the draft reaches now, after rule 16’s exclusions (only active members; preferences and category defaults; marketing consent; suppressed e-mail; the daily cap over the last 24 hours), and stores it on the draft. Only a draft is estimated.',
  request: { params: AdminBroadcastIdParamsSchema, ...withKey },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: { description: 'The draft with its estimate.', content: body(AdminBroadcastSchema) },
  },
});

export const adminBroadcastScheduleRoute = createRoute({
  ...sends,
  method: 'post',
  path: '/broadcasts/{id}/schedule',
  summary: 'Ask for approval to send a broadcast',
  description:
    'Rule 15: a draft is sent only after a second admin approves it, and the approval shows its estimate. The estimate must be under 15 minutes old (409 `illegal_state` otherwise; GAP-MOD11-33). The broadcast waits as `pending_approval`; when approved it is `scheduled` (at `scheduled_for`, or at once). A `scheduled_for` in the past is 422.',
  request: {
    params: AdminBroadcastIdParamsSchema,
    ...withKey,
    body: json(AdminBroadcastScheduleSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    202: {
      description: 'Sent for approval; nothing is sent yet.',
      content: body(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminBroadcastCancelRoute = createRoute({
  ...sends,
  method: 'post',
  path: '/broadcasts/{id}/cancel',
  summary: 'Cancel a broadcast',
  description:
    'From `draft`, `pending_approval` (the requester’s own approval request is withdrawn; anyone else’s can no longer be approved), `scheduled` or `sending` (the delivery job sends no further row of a cancelled broadcast). `sent` and `cancelled` are final (409 `illegal_state`).',
  request: {
    params: AdminBroadcastIdParamsSchema,
    ...withKey,
    body: json(AdminBroadcastCancelSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: { description: 'The cancelled broadcast.', content: body(AdminBroadcastSchema) },
  },
});

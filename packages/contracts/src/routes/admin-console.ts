import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminNotificationPageSchema,
  AdminNotificationQuerySchema,
  AdminNotificationSchema,
  AdminNotificationsMarkedSchema,
  AdminSavedViewCreateSchema,
  AdminSavedViewListSchema,
  AdminSavedViewPatchSchema,
  AdminSavedViewQuerySchema,
  AdminSavedViewSchema,
} from '../schemas/admin-console';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The console shell's notifications and saved views (MOD-00 plan §4.1, stage B; [ADM A04];
// GAP-MOD00-07, TRX-026). Session-only: every row is the signed-in admin's own, and another
// admin's row answers 404, never 403, so ids cannot be probed. Writes take an `Idempotency-Key`;
// saved-view changes also take `If-Match` (the `ETag` of `updated_at`) and are audited.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const WRITE_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const IF_MATCH_PROBLEMS = ['precondition_required', 'precondition_failed'] as const;
const common = (tag: string) => ({
  tags: [tag],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const notificationId = z.object({ notification_id: z.uuid() });
const viewId = z.object({ view_id: z.uuid() });

// ---- Notifications ---------------------------------------------------------------------------

const NOTIFICATIONS = 'Admin console: notifications';

export const adminNotificationListRoute = createRoute({
  ...common(NOTIFICATIONS),
  method: 'get',
  path: '/notifications',
  summary: 'Your notifications, newest first',
  description:
    'The bell and `/notifications` (A04). `unread_count` counts every unread notification, whatever the filters.',
  request: { query: AdminNotificationQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation'),
    200: { description: 'One page of notifications.', content: body(AdminNotificationPageSchema) },
  },
});

export const adminNotificationReadRoute = createRoute({
  ...common(NOTIFICATIONS),
  method: 'post',
  path: '/notifications/{notification_id}/read',
  summary: 'Mark one notification read',
  description: 'Already read: unchanged, the same answer. Another admin’s notification is 404.',
  request: { params: notificationId, headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found'),
    200: { description: 'The notification, read.', content: body(AdminNotificationSchema) },
  },
});

export const adminNotificationReadAllRoute = createRoute({
  ...common(NOTIFICATIONS),
  method: 'post',
  path: '/notifications/read-all',
  summary: 'Mark every notification read',
  request: { headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: {
      description: 'How many were unread and are now read.',
      content: body(AdminNotificationsMarkedSchema),
    },
  },
});

// ---- Saved views -----------------------------------------------------------------------------

const VIEWS = 'Admin console: saved views';

export const adminSavedViewListRoute = createRoute({
  ...common(VIEWS),
  method: 'get',
  path: '/saved-views',
  summary: "A list's saved views",
  description:
    'Your own views of the module, by name, then those shared with a role you hold through a live grant (GAP-MOD00-85). A shared view opens with your own scope.',
  request: { query: AdminSavedViewQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation'),
    200: { description: 'The views.', content: body(AdminSavedViewListSchema) },
  },
});

export const adminSavedViewCreateRoute = createRoute({
  ...common(VIEWS),
  method: 'post',
  path: '/saved-views',
  summary: 'Save a view',
  description:
    'A name already used for this module is 409 `duplicate`. `shared_role_id` must be a role you hold through a live grant, else 422.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminSavedViewCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'duplicate'),
    201: {
      description: 'The view, with its `ETag`.',
      content: body(AdminSavedViewSchema),
    },
  },
});

export const adminSavedViewPatchRoute = createRoute({
  ...common(VIEWS),
  method: 'patch',
  path: '/saved-views/{view_id}',
  summary: 'Change a saved view',
  description: 'Your own view only; a view shared with you, or another admin’s, is 404.',
  request: {
    params: viewId,
    headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
    body: json(AdminSavedViewPatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found', 'duplicate'),
    200: { description: 'The view, with its new `ETag`.', content: body(AdminSavedViewSchema) },
  },
});

export const adminSavedViewDeleteRoute = createRoute({
  ...common(VIEWS),
  method: 'delete',
  path: '/saved-views/{view_id}',
  summary: 'Delete a saved view',
  description: 'Your own view only; a view shared with you, or another admin’s, is 404.',
  request: {
    params: viewId,
    headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found'),
    204: { description: 'Deleted.' },
  },
});

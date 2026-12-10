import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminAnnouncementCreateSchema,
  AdminAnnouncementListQuerySchema,
  AdminAnnouncementPageSchema,
  AdminAnnouncementPatchSchema,
  AdminAnnouncementSchema,
  AnnouncementIdParamsSchema,
} from '../schemas/announcements';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// In-app announcements (MOD-11-API-05c; plan §4, [ADM A26], rule 18; TRX-037; GAP-MOD11-41 to
// -48). Staff routes take `announcements.manage`; every write takes an `Idempotency-Key`, an
// `If-Match` on change, and a reason. The member routes are MOD-11-API-05c-b.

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
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const admin = {
  tags: ['Admin notifications: announcements'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'announcements.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminAnnouncementListRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/announcements',
  summary: 'Announcements',
  description: 'Newest first, optionally by status and placement (GAP-MOD11-48).',
  request: { query: AdminAnnouncementListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of announcements.', content: body(AdminAnnouncementPageSchema) },
  },
});

export const adminAnnouncementGetRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/announcements/{id}',
  summary: 'One announcement',
  description: 'The announcement, with its `ETag` (`updated_at` in microseconds) for `If-Match`.',
  request: { params: AnnouncementIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The announcement.', content: body(AdminAnnouncementSchema) },
  },
});

export const adminAnnouncementCreateRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/announcements',
  summary: 'Write an announcement',
  description:
    'Always a draft (GAP-MOD11-42). Its keys need not have text yet: publishing checks them (GAP-MOD11-45).',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminAnnouncementCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: { description: 'The new draft.', content: body(AdminAnnouncementSchema) },
  },
});

export const adminAnnouncementPatchRoute = createRoute({
  ...admin,
  method: 'patch',
  path: '/announcements/{id}',
  summary: 'Change, publish or end an announcement',
  description:
    'Field changes, or `status` on its own. `published` publishes a draft at once (200), or for an all-member audience `{}` files an approval (202, rule 18); each key needs published `en` text (422 otherwise). `archived` ends it; that is final. A published announcement takes only `ends_at`, `priority` and `dismissible` (409 `illegal_state`, cause `published_locked`, otherwise; GAP-MOD11-43).',
  request: {
    params: AnnouncementIdParamsSchema,
    headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
    body: json(AdminAnnouncementPatchSchema),
  },
  responses: {
    ...problemResponses(
      ...WRITE_PROBLEMS,
      'precondition_required',
      'precondition_failed',
      'not_found',
      'illegal_state',
    ),
    200: { description: 'The changed announcement.', content: body(AdminAnnouncementSchema) },
    202: {
      description: 'Sent for approval; nothing has changed yet.',
      content: body(AdminApprovalAcceptedSchema),
    },
  },
});

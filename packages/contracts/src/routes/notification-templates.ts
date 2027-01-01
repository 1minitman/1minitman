import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  AdminTemplateCodeParamsSchema,
  AdminTemplateCreateSchema,
  AdminTemplatePageSchema,
  AdminTemplatePatchSchema,
  AdminTemplatePreviewRequestSchema,
  AdminTemplatePreviewSchema,
  AdminTemplateSchema,
  AdminTemplateTestSendRequestSchema,
  AdminTemplateTestSendSchema,
} from '../schemas/notification-templates';
import { CursorQuerySchema } from '../schemas/pagination';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Admin notification templates (MOD-11-API-04a; plan §4, [ADM A25], rules 5 and 8; TRX-152).
// Every write takes an `Idempotency-Key` and a reason (`notifications.templates` requires one).

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const TAG = 'Admin notifications: templates';
const common = {
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'notifications.templates',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminTemplateListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/templates',
  summary: 'Notification templates',
  description:
    'Every template by code, with the locales whose title and body are published and the rows sent in the last 7 days.',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of templates.', content: body(AdminTemplatePageSchema) },
  },
});

export const adminTemplateGetRoute = createRoute({
  ...common,
  method: 'get',
  path: '/templates/{code}',
  summary: 'One notification template',
  description: 'The template, with its `ETag` (its `version`) for `If-Match`.',
  request: { params: AdminTemplateCodeParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The template.', content: body(AdminTemplateSchema) },
  },
});

export const adminTemplateCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/templates',
  summary: 'Add a member template',
  description:
    'Codes N37 to N99 (TRX-059). The category and both keys must exist; `bypass_quiet_hours` only in `security` (rule 8). It starts with no required channel and `throttle_rule` `instant` (GAP-MOD11-01). A code in use is 409.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminTemplateCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'duplicate'),
    201: { description: 'The new template.', content: body(AdminTemplateSchema) },
  },
});

export const adminTemplatePatchRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/templates/{code}',
  summary: 'Change a notification template',
  description:
    '`required_channels` alone is an approval request (202, GAP-MOD11-17); any other fields are written at once (200) and raise the version. Both in one request is 422. Required channels stay a subset of the channels (rule 5); `bypass_quiet_hours` only in `security` (rule 8).',
  request: {
    params: AdminTemplateCodeParamsSchema,
    headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
    body: json(AdminTemplatePatchSchema),
  },
  responses: {
    ...problemResponses(
      ...WRITE_PROBLEMS,
      'precondition_required',
      'precondition_failed',
      'not_found',
    ),
    200: { description: 'The changed template.', content: body(AdminTemplateSchema) },
    202: {
      description: 'Sent for approval; nothing has changed yet.',
      content: body(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminTemplatePreviewRoute = createRoute({
  ...common,
  method: 'post',
  path: '/templates/{code}/preview',
  summary: 'Preview a template',
  description:
    'Renders the title and body for each asked locale and channel with the sample values, as `notifications.deliver` would (MOD-11-API-04b, TRX-164). A part that does not render says why: no copy, a missing value, ICU that delivery cannot render yet (plural, select: GAP-MOD11-19), ICU syntax with line and column, or no link base (GAP-MOD11-20). Nothing is stored or sent; no audit (plan §4).',
  request: { params: AdminTemplateCodeParamsSchema, body: json(AdminTemplatePreviewRequestSchema) },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found', 'dependency_unavailable'),
    200: {
      description: 'One item per locale and channel.',
      content: body(AdminTemplatePreviewSchema),
    },
  },
});

export const adminTemplateTestSendRoute = createRoute({
  ...common,
  method: 'post',
  path: '/templates/{code}/test-send',
  summary: 'E-mail a test of a template to yourself',
  description:
    'Renders the e-mail in one locale and sends it at once to the calling admin\'s own address, subject "[TEST] …" ([ADM A25]). No field or header names the recipient. Not through the outbox: no notification row, preferences or suppression. The template must list `email`, and every part must render, else 422. Push and SMS test sends wait for GAP-MOD11-02; no rate limit yet (GAP-MOD11-21). Audited as `template.test_send` before the send; a send the vendor refuses (502) adds `template.test_send_failed` (TRX-1169).',
  request: {
    params: AdminTemplateCodeParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminTemplateTestSendRequestSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'provider_error'),
    202: { description: 'Sent.', content: body(AdminTemplateTestSendSchema) },
  },
});

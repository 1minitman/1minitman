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
  AdminTestDestinationChannelParamsSchema,
  AdminTestDestinationDeleteSchema,
  AdminTestDestinationsSchema,
  AdminTestPushDestinationSchema,
  AdminTestSmsCodeSentSchema,
  AdminTestSmsDestinationSchema,
  AdminTestSmsVerifySchema,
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
/** P-1423 (TRX-1198; migration 0379): an admin's test sends and test-number codes. */
const TEST_SEND_POLICY = 'admin.test_send';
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
  [RATE_LIMIT_POLICY_EXTENSION]: TEST_SEND_POLICY,
  method: 'post',
  path: '/templates/{code}/test-send',
  summary: 'Send a test of a template to yourself',
  description:
    'Renders the template in one locale on one channel and sends it at once to the calling admin\'s own destination, starting "[TEST] " ([ADM A25]): e-mail to their own address; push to their own test push token and SMS to their own confirmed number (`/admin/v1/me/test-destinations`, P-1423, GAP-MOD11-02). No field or header names the recipient. Not through the outbox: no notification row, preferences or suppression. The template must list the channel, the admin must have a destination for it, and every part must render, else 422. Limited by `admin.test_send` per admin (P-1423, superseding GAP-MOD11-21). Audited as `template.test_send` before the send; a send the vendor refuses (502) adds `template.test_send_failed` (TRX-1169).',
  request: {
    params: AdminTemplateCodeParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminTemplateTestSendRequestSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'provider_error', 'rate_limited'),
    202: { description: 'Sent.', content: body(AdminTemplateTestSendSchema) },
  },
});

// P-1423 (TRX-1198; GAP-MOD11-02, migration 0033's admin_test_destinations): the calling admin's own
// push and SMS test destinations. Only the session's admin is ever read or written; a number is kept
// only once the one-time code sent to it is confirmed (coordinator, 1 Jan 2027).

export const adminTestDestinationsGetRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/test-destinations',
  summary: 'Your push and SMS test destinations',
  description:
    "The calling admin's own test push token and SMS number, masked, and a number waiting for its code. Never another admin's; never in clear.",
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'dependency_unavailable'),
    200: { description: 'Masked destinations.', content: body(AdminTestDestinationsSchema) },
  },
});

export const adminTestPushDestinationPutRoute = createRoute({
  ...common,
  method: 'put',
  path: '/me/test-destinations/push',
  summary: 'Set your push test destination',
  description:
    'Keeps an Expo push token of your own test device (pasted from a build that shows it), sealed at rest; a later test send on push goes to it. Audited as `admin.test_destination.set`, masked.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminTestPushDestinationSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: { description: 'Kept.', content: body(AdminTestDestinationsSchema) },
  },
});

export const adminTestSmsDestinationPutRoute = createRoute({
  ...common,
  [RATE_LIMIT_POLICY_EXTENSION]: TEST_SEND_POLICY,
  method: 'put',
  path: '/me/test-destinations/sms',
  summary: 'Send a code to a new SMS test number',
  description:
    "Sends a six-digit code to the number; it becomes your SMS test destination only when the code is confirmed (`…/sms/verify`) within its life. The pending number and the code's hash live only in the verification store; a store that cannot answer is 503 with Retry-After, never a send without it. Counts toward `admin.test_send`. Audited as `admin.test_destination.code_sent`, masked.",
  request: { headers: IdempotencyHeadersSchema, body: json(AdminTestSmsDestinationSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'provider_error', 'rate_limited'),
    202: { description: 'A code was sent.', content: body(AdminTestSmsCodeSentSchema) },
  },
});

export const adminTestSmsDestinationVerifyRoute = createRoute({
  ...common,
  method: 'post',
  path: '/me/test-destinations/sms/verify',
  [RATE_LIMIT_POLICY_EXTENSION]: TEST_SEND_POLICY,
  summary: 'Confirm your new SMS test number',
  description:
    'Checks the code sent to the pending number; a right code keeps the number (sealed at rest) and ends the code. Each check claims one of five tries before the code is checked; past them, or expired, the code is ended (410). Counted under `admin.test_send`. Audited as `admin.test_destination.set`, masked.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminTestSmsVerifySchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'code_wrong', 'code_expired', 'rate_limited'),
    200: { description: 'Kept.', content: body(AdminTestDestinationsSchema) },
  },
});

export const adminTestDestinationDeleteRoute = createRoute({
  ...common,
  method: 'delete',
  path: '/me/test-destinations/{channel}',
  summary: 'Remove one of your test destinations',
  description:
    'Removes your push or SMS test destination (and, for SMS, a code still pending). Audited as `admin.test_destination.remove`. Removing none is 200 with nothing changed.',
  request: {
    params: AdminTestDestinationChannelParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminTestDestinationDeleteSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: { description: 'Removed.', content: body(AdminTestDestinationsSchema) },
  },
});

import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  AdminEmailSuppressionListQuerySchema,
  AdminEmailSuppressionPageSchema,
  AdminEmailSuppressionRemoveSchema,
  AdminEmailSuppressionSchema,
  AdminEmailSuppressionSearchSchema,
  AdminNotificationLogListQuerySchema,
  AdminNotificationLogPageSchema,
  AdminTrustedContactMessageListQuerySchema,
  AdminTrustedContactMessagePageSchema,
} from '../schemas/notification-logs';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The A26 logs (MOD-11-API-06; plan §4, [ADM A26], rule 20; TRX-165). Reads under
// `notifications.read`; removing a suppression under `notifications.templates` with a reason.
// The spec's `GET|DELETE /email-suppressions/:email` are the search and remove POSTs, so an
// address is never in a path or a query (GAP-MOD11-23; plan §11, the address-in-URL risk).

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
] as const satisfies readonly ProblemCode[];
const TAG = 'Admin notifications: logs';
const reader = {
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'notifications.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminNotificationLogListRoute = createRoute({
  ...reader,
  method: 'get',
  path: '/notifications/logs',
  summary: 'Notification delivery log',
  description:
    'Notifications in a window on `created_at`: the last 24 hours unless `from` is given, never more than 90 days back (rule 20). Parameters are listed by name only.',
  request: { query: AdminNotificationLogListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'One page of the log.', content: body(AdminNotificationLogPageSchema) },
  },
});

export const adminEmailSuppressionListRoute = createRoute({
  ...reader,
  method: 'get',
  path: '/email-suppressions',
  summary: 'E-mail suppressions',
  description: 'Suppressed addresses, masked, newest first; optionally one reason.',
  request: { query: AdminEmailSuppressionListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'One page of suppressions.',
      content: body(AdminEmailSuppressionPageSchema),
    },
  },
});

export const adminEmailSuppressionSearchRoute = createRoute({
  ...reader,
  method: 'post',
  path: '/email-suppressions/search',
  summary: 'Find one suppressed address',
  description:
    'Exact search: the address in the body. The answer shows it masked; 404 when it is not suppressed. Nothing is written.',
  request: { body: json(AdminEmailSuppressionSearchSchema) },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: { description: 'The suppression.', content: body(AdminEmailSuppressionSchema) },
  },
});

export const adminEmailSuppressionRemoveRoute = createRoute({
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'notifications.templates',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'post',
  path: '/email-suppressions/remove',
  summary: 'Remove a suppression',
  description:
    'The address gets mail again. A reason is required and audited (`email_suppression.remove`, the address masked). An `unsubscribe_marketing` row is the member’s own choice: 409 (GAP-MOD11-24).',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminEmailSuppressionRemoveSchema) },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'not_found',
      'illegal_state',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'The removed suppression.', content: body(AdminEmailSuppressionSchema) },
  },
});

export const adminTrustedContactMessageListRoute = createRoute({
  ...reader,
  method: 'get',
  path: '/notifications/trusted-contact-messages',
  summary: 'Trusted-contact messages',
  description:
    'Messages to and from members’ trusted contacts (MOD-13’s table, read here only): the contact masked, no bodies (none are stored). Same window as the notification log.',
  request: { query: AdminTrustedContactMessageListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'One page of messages.',
      content: body(AdminTrustedContactMessagePageSchema),
    },
  },
});

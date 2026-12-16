import { createRoute, z } from '@hono/zod-openapi';

import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminRefundCreateSchema,
  AdminRefundListSchema,
  AdminRefundQuerySchema,
  AdminRefundSchema,
} from '../schemas/admin-billing';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1/billing/refunds` (MOD-10-API-08a, P-0519; plan §4.3 A20; rules 13–15; TRX-308).

const TAG = 'Admin billing: refunds';
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const common = (permission: string) => ({
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});

export const adminRefundCreateRoute = createRoute({
  ...common('billing.refund'),
  method: 'post',
  path: '/billing/refunds',
  summary: 'Ask for a refund (sent for approval)',
  description:
    "Rule 14: every admin refund waits for a second admin's approval (`billing.refund_large`); the " +
    'requester cannot approve it. Once approved, the refund is asked of the provider and its ' +
    'outcome recorded; Flutterwave pays back over days. Rule 15: never more than was paid less the ' +
    'refunds already asked for or made (422). Rule 13: an App Store purchase is refunded by Apple ' +
    '(409 `store_billed`); Google Play is refunded through RevenueCat. A paid plan kept for a ' +
    'refund (A19: `subscription_exists`, `subscription_changed`) is refunded here.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: body(AdminRefundCreateSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'validation',
      'not_found',
      'store_billed',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
      'dependency_unavailable',
    ),
    202: {
      description: 'Sent for approval; nothing has been refunded yet.',
      content: body(AdminApprovalAcceptedSchema),
    },
  },
});

export const adminRefundListRoute = createRoute({
  ...common('billing.read'),
  method: 'get',
  path: '/billing/refunds',
  summary: 'Refunds',
  description: 'Newest first, at most 100; by transaction or status.',
  request: { query: AdminRefundQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'The refunds.', content: body(AdminRefundListSchema) },
  },
});

export const adminRefundGetRoute = createRoute({
  ...common('billing.read'),
  method: 'get',
  path: '/billing/refunds/{id}',
  summary: 'A refund',
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The refund.', content: body(AdminRefundSchema) },
  },
});

export const ADMIN_BILLING_ROUTES = [
  adminRefundCreateRoute,
  adminRefundListRoute,
  adminRefundGetRoute,
] as const;

import { createRoute, z } from '@hono/zod-openapi';

import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminDisputeAcceptSchema,
  AdminDisputeDetailSchema,
  AdminDisputeEvidenceBuildSchema,
  AdminDisputeListSchema,
  AdminDisputeQuerySchema,
  AdminDisputeSchema,
  AdminDisputeSubmitSchema,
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

// `/admin/v1/billing/disputes` (MOD-10-API-08b, P-0520; ADM A20; rule 23; TRX-308).

const DISPUTES_TAG = 'Admin billing: disputes';
const disputes = (permission: string) => ({ ...common(permission), tags: [DISPUTES_TAG] });

export const adminDisputeListRoute = createRoute({
  ...disputes('billing.read'),
  method: 'get',
  path: '/billing/disputes',
  summary: 'Disputes',
  description:
    "Flutterwave's chargebacks, copied every hour; soonest due first, at most 100; by status or " +
    'transaction. Stores handle their own.',
  request: { query: AdminDisputeQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'The disputes.', content: body(AdminDisputeListSchema) },
  },
});

export const adminDisputeGetRoute = createRoute({
  ...disputes('billing.read'),
  method: 'get',
  path: '/billing/disputes/{id}',
  summary: 'A dispute',
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The dispute and its payment.', content: body(AdminDisputeDetailSchema) },
  },
});

const decision = (what: string) => ({
  ...problemResponses(
    ...READ_PROBLEMS,
    'validation',
    'not_found',
    'already_decided',
    'not_pending',
    'idempotency_key_required',
    'idempotency_key_reused',
    'idempotency_in_progress',
  ),
  202: {
    description: `${what} recorded; sent to Flutterwave within about a minute.`,
    content: body(AdminDisputeSchema),
  },
});

export const adminDisputeAcceptRoute = createRoute({
  ...disputes('billing.disputes'),
  method: 'post',
  path: '/billing/disputes/{id}/accept',
  summary: 'Accept a chargeback',
  description:
    'The amount stays with the member and the dispute closes. A decision is final: a second ' +
    'answers 409 `already_decided`; a dispute no longer open answers 409 `not_pending`.',
  request: {
    headers: IdempotencyHeadersSchema,
    params: z.object({ id: z.uuid() }),
    body: { content: body(AdminDisputeAcceptSchema), required: true },
  },
  responses: decision('The acceptance'),
});

export const adminDisputeSubmitRoute = createRoute({
  ...disputes('billing.disputes'),
  method: 'post',
  path: '/billing/disputes/{id}/submit',
  summary: 'Decline a chargeback',
  description:
    'Declines the chargeback at Flutterwave with the comment; the card issuer then reviews it. A ' +
    'decision is final: a second answers 409 `already_decided`; a dispute no longer open answers ' +
    '409 `not_pending`. The evidence pack sent with it is P-0525 (MOD-10-API-08c).',
  request: {
    headers: IdempotencyHeadersSchema,
    params: z.object({ id: z.uuid() }),
    body: { content: body(AdminDisputeSubmitSchema), required: true },
  },
  responses: decision('The decline'),
});

export const adminDisputeEvidenceRoute = createRoute({
  ...disputes('billing.disputes'),
  method: 'post',
  path: '/billing/disputes/{id}/evidence-pack',
  summary: 'Build the evidence pack',
  description:
    'Builds (or rebuilds) the evidence pack of an open, undecided dispute from what we hold about ' +
    'the payment: facts and counts only, the purchase country only, support tickets by reference ' +
    'only. The admin reviews it before declining. 409 `already_decided` once decided, ' +
    '`not_pending` once no longer open. The PDF and its upload to Flutterwave follow ' +
    '(GAP-MOD10-81, GAP-MOD10-82).',
  request: {
    headers: IdempotencyHeadersSchema,
    params: z.object({ id: z.uuid() }),
    body: { content: body(AdminDisputeEvidenceBuildSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'validation',
      'not_found',
      'already_decided',
      'not_pending',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: { description: 'The dispute with its pack.', content: body(AdminDisputeDetailSchema) },
  },
});

export const ADMIN_BILLING_ROUTES = [
  adminRefundCreateRoute,
  adminRefundListRoute,
  adminRefundGetRoute,
  adminDisputeListRoute,
  adminDisputeGetRoute,
  adminDisputeAcceptRoute,
  adminDisputeSubmitRoute,
  adminDisputeEvidenceRoute,
] as const;

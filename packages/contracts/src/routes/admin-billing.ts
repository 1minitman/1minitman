import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminBillingIdParamSchema,
  AdminBillingReasonSchema,
  AdminDriftResyncSchema,
  AdminReconciliationExplainSchema,
  AdminReconciliationItemSchema,
  AdminUserIdParamSchema,
  AdminWebhookReplaySchema,
  AdminEntitlementMatrixSchema,
  AdminInvoicePageSchema,
  AdminInvoicePdfLinkSchema,
  AdminInvoicesQuerySchema,
  AdminOffersSchema,
  AdminPendingFulfilmentPageSchema,
  AdminPendingFulfilmentQuerySchema,
  AdminPlansSchema,
  AdminPricesQuerySchema,
  AdminPricesSchema,
  AdminReconciliationDetailSchema,
  AdminReconciliationPageSchema,
  AdminReconciliationQuerySchema,
  AdminRevenueQuerySchema,
  AdminRevenueSchema,
  AdminRoleDriftSchema,
  AdminSubscriptionDetailSchema,
  AdminSubscriptionPageSchema,
  AdminSubscriptionsQuerySchema,
  AdminTransactionDetailSchema,
  AdminTransactionPageSchema,
  AdminTransactionsQuerySchema,
  AdminTrialPageSchema,
  AdminTrialsQuerySchema,
  AdminWebhookDetailSchema,
  AdminWebhookPageSchema,
  AdminWebhooksQuerySchema,
} from '../schemas/admin-billing';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Admin billing reads on `/admin/v1` (MOD-10-API-10a, P-0523; plan §4.1 "Admin"; [ADM A19],
// [ADM A21], [ADM A22], [ADM A23]; TRX-311). Every answer is `Cache-Control: no-store`. The reads
// are global: no country scope is stated for billing (GAP-MOD10-76). The three detail reads that
// show a member's billing (a subscription, a transaction, a webhook payload) write one audit row.

const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'validation',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const noStore = z.object({ 'Cache-Control': z.literal('no-store') });
const read = (permission: string, tag: string) => ({
  tags: [tag],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get' as const,
});
const A19 = read('billing.read', 'Admin billing (A19)');
const A21 = read('billing.read', 'Admin plans and prices (A21)');
const ok = <T>(description: string, schema: T, ...extra: ProblemCode[]) => ({
  ...problemResponses(...READ_PROBLEMS, ...extra),
  200: { description, headers: noStore, content: json(schema) },
});

export const adminBillingSubscriptionsRoute = createRoute({
  ...A19,
  path: '/billing/subscriptions',
  summary: 'Subscriptions',
  description:
    'Every subscription, newest first, filtered by member, status, provider or environment: plan, provider and its subscription id, status, period end, grace, trial, scheduled change, environment.',
  request: { query: AdminSubscriptionsQuerySchema },
  responses: ok('A page of subscriptions.', AdminSubscriptionPageSchema),
});

export const adminBillingSubscriptionRoute = createRoute({
  ...A19,
  path: '/billing/subscriptions/{id}',
  summary: 'One subscription',
  description:
    'The subscription with its timeline (`subscription_events`), its grants, its money rows, its trial and the member’s saved lapse choice. Audited `billing.subscription.view`.',
  request: { params: AdminBillingIdParamSchema },
  responses: ok('The subscription.', AdminSubscriptionDetailSchema, 'not_found'),
});

export const adminBillingTransactionsRoute = createRoute({
  ...A19,
  path: '/billing/transactions',
  summary: 'Transactions',
  description:
    'The money ledger, newest first, sandbox rows included and labelled: kind, status, amount, credit, charged currency, method, 3-DS, failure code, environment.',
  request: { query: AdminTransactionsQuerySchema },
  responses: ok('A page of transactions.', AdminTransactionPageSchema),
});

export const adminBillingTransactionRoute = createRoute({
  ...A19,
  path: '/billing/transactions/{id}',
  summary: 'One transaction',
  description:
    'The transaction with its receipt and its refunds. Audited `billing.transaction.view`.',
  request: { params: AdminBillingIdParamSchema },
  responses: ok('The transaction.', AdminTransactionDetailSchema, 'not_found'),
});

export const adminBillingPendingFulfilmentRoute = createRoute({
  ...A19,
  path: '/billing/pending-fulfilment',
  summary: 'Paid and not fulfilled',
  description:
    'Every paid row still waiting (`fulfilment_pending_at`), oldest first, with its cause: `subscription_exists` (a web plan paid while one is live), `subscription_changed` (the subscription changed before the payment), `badge_unfulfilled` (a Black Badge paid before its fulfilment adapter). Each is settled through the refund form (`refund_path`, MOD-10-API-08).',
  request: { query: AdminPendingFulfilmentQuerySchema },
  responses: ok('A page of waiting payments.', AdminPendingFulfilmentPageSchema),
});

export const adminBillingInvoicesRoute = createRoute({
  ...A19,
  path: '/billing/invoices',
  summary: 'Receipts',
  description: 'Every receipt, newest first, and whether its PDF is rendered.',
  request: { query: AdminInvoicesQuerySchema },
  responses: ok('A page of receipts.', AdminInvoicePageSchema),
});

export const adminBillingInvoicePdfRoute = createRoute({
  ...A19,
  path: '/billing/invoices/{id}/pdf',
  summary: 'A receipt PDF',
  description:
    'A 300-second link to the receipt PDF in the receipts bucket. 409 `not_rendered` while it is being made; 503 where the bucket is not set.',
  request: { params: AdminBillingIdParamSchema },
  responses: ok('The link.', AdminInvoicePdfLinkSchema, 'not_found', 'not_rendered'),
});

export const adminBillingDriftRoute = createRoute({
  ...A19,
  path: '/billing/drift',
  summary: 'Role drift',
  description:
    'Members whose cached role or plan differs from the computed one (`v_role_drift`; should be empty), at most 500.',
  responses: ok('The drifted members.', AdminRoleDriftSchema),
});

export const adminBillingWebhooksRoute = createRoute({
  ...A19,
  path: '/billing/webhooks',
  summary: 'Billing webhooks',
  description:
    'Stored RevenueCat and Flutterwave events, newest first: status, attempts, the last error and whether it can never pass.',
  request: { query: AdminWebhooksQuerySchema },
  responses: ok('A page of events.', AdminWebhookPageSchema),
});

export const adminBillingWebhookRoute = createRoute({
  ...A19,
  path: '/billing/webhooks/{id}',
  summary: 'One billing webhook',
  description:
    'The event with its payload and processing log. Audited `billing.webhook.view` (the payload is personal data).',
  request: { params: AdminBillingIdParamSchema },
  responses: ok('The event.', AdminWebhookDetailSchema, 'not_found'),
});

export const adminBillingReconciliationRoute = createRoute({
  ...A19,
  path: '/billing/reconciliation',
  summary: 'Reconciliation runs',
  description: 'Runs of ours against the provider, newest first, with their counts.',
  request: { query: AdminReconciliationQuerySchema },
  responses: ok('A page of runs.', AdminReconciliationPageSchema),
});

export const adminBillingReconciliationRunRoute = createRoute({
  ...A19,
  path: '/billing/reconciliation/{id}',
  summary: 'One reconciliation run',
  description: 'The run and its tracked differences.',
  request: { params: AdminBillingIdParamSchema },
  responses: ok('The run.', AdminReconciliationDetailSchema, 'not_found'),
});

export const adminPlansRoute = createRoute({
  ...A21,
  path: '/plans',
  summary: 'Plans',
  description: 'The plan rows, read-only.',
  responses: ok('The plans.', AdminPlansSchema),
});

export const adminPricesRoute = createRoute({
  ...A21,
  path: '/prices',
  summary: 'Prices',
  description: 'The current price versions, or every version with `history=true`.',
  request: { query: AdminPricesQuerySchema },
  responses: ok('The prices.', AdminPricesSchema),
});

export const adminEntitlementMatrixRoute = createRoute({
  ...A21,
  path: '/entitlements/matrix',
  summary: 'The entitlement matrix',
  description: 'Every entitlement key, its value for each role, and the matrix version.',
  responses: ok('The matrix.', AdminEntitlementMatrixSchema),
});

export const adminTrialsRoute = createRoute({
  ...A21,
  path: '/trials',
  summary: 'Trials',
  description: 'The app’s trials (`trials`), newest first.',
  request: { query: AdminTrialsQuerySchema },
  responses: ok('A page of trials.', AdminTrialPageSchema),
});

export const adminRevenueReportRoute = createRoute({
  ...read('analytics.read', 'Admin revenue reports (A23)'),
  path: '/reports/revenue',
  summary: 'Revenue',
  description:
    'Revenue in US dollars by day, provider, product and member country for at most 366 days, from `mv_revenue_daily` (production only, as of its last refresh), or straight from the ledger with sandbox rows when `include_sandbox=true`.',
  request: { query: AdminRevenueQuerySchema },
  responses: ok('The rows.', AdminRevenueSchema),
});

export const adminOffersRoute = createRoute({
  ...read('offers.read', 'Admin offers (A22)'),
  path: '/offers',
  summary: 'Offers (read-only)',
  description:
    'The offer campaigns, read-only while `offers.enabled` is false (A22 is deferred; OD-01).',
  responses: ok('The campaigns.', AdminOffersSchema),
});

export const adminOfferPublishRoute = createRoute({
  tags: ['Admin offers (A22)'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'offers.publish',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'post',
  path: '/offers/{id}/publish',
  summary: 'Publish an offer',
  description:
    'Always 409 `offers_disabled`: A22 is deferred (OD-01) and `offers.enabled` is false. Writes nothing.',
  request: { params: AdminBillingIdParamSchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'permission', 'validation', 'offers_disabled'),
    204: { description: 'Never answered while offers are disabled.' },
  },
});

// ---------------------------------------------------------------------- A19 writes (P-0524)

const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const write = (permission: string) => ({
  tags: ['Admin billing (A19)'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'post' as const,
});

export const adminBillingWebhookReplayRoute = createRoute({
  ...write('billing.webhooks_replay'),
  path: '/billing/webhooks/{id}/replay',
  summary: 'Replay a failed billing webhook',
  description:
    'A correctly signed billing event whose processing failed goes back to `received`, and `billing.sync` applies it on its next run (a refusal marked permanent included). Any other event is 409 `illegal_state`: an event already processed is not applied twice; to correct a member whose state is wrong, resync them (`/billing/drift/{user_id}/resync`). Audited `billing.webhook.replay` with the reason.',
  request: {
    params: AdminBillingIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminBillingReasonSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: {
      description: 'Queued for billing.sync.',
      headers: noStore,
      content: json(AdminWebhookReplaySchema),
    },
  },
});

export const adminBillingDriftResyncRoute = createRoute({
  ...write('billing.webhooks_replay'),
  path: '/billing/drift/{user_id}/resync',
  summary: 'Resync a member',
  description:
    'Recomputes the member’s role from their grants now (`refresh_member_role`), and records a RevenueCat re-read of their store purchases for `billing.sync` (as a restore does). A member with no purchase keeps their role. Audited `billing.drift.resync` with the reason.',
  request: {
    params: AdminUserIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminBillingReasonSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    200: {
      description: 'The role before and after.',
      headers: noStore,
      content: json(AdminDriftResyncSchema),
    },
  },
});

export const adminBillingReconciliationExplainRoute = createRoute({
  ...write('billing.reconcile'),
  path: '/billing/reconciliation/items/{id}/explain',
  summary: 'Mark a difference explained',
  description:
    'An open reconciliation difference becomes `explained` with the note (up to 2000 characters). One already explained or resolved is 409 `illegal_state`. Audited `billing.reconciliation.explain` with the reason.',
  request: {
    params: AdminBillingIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminReconciliationExplainSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: {
      description: 'The explained difference.',
      headers: noStore,
      content: json(AdminReconciliationItemSchema),
    },
  },
});

/** Every route of this file, for the surface's mount and the documents. */
export const ADMIN_BILLING_ROUTES = [
  adminBillingSubscriptionsRoute,
  adminBillingSubscriptionRoute,
  adminBillingTransactionsRoute,
  adminBillingTransactionRoute,
  adminBillingPendingFulfilmentRoute,
  adminBillingInvoicesRoute,
  adminBillingInvoicePdfRoute,
  adminBillingDriftRoute,
  adminBillingWebhooksRoute,
  adminBillingWebhookRoute,
  adminBillingReconciliationRoute,
  adminBillingReconciliationRunRoute,
  adminPlansRoute,
  adminPricesRoute,
  adminEntitlementMatrixRoute,
  adminTrialsRoute,
  adminRevenueReportRoute,
  adminOffersRoute,
  adminOfferPublishRoute,
  adminBillingWebhookReplayRoute,
  adminBillingDriftResyncRoute,
  adminBillingReconciliationExplainRoute,
] as const;

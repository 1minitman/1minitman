import { createRoute, z } from '@hono/zod-openapi';
import { AdminApprovalAcceptedSchema, AdminExportSchema } from '../schemas/admin';
import {
  AdminBillingExportSchema,
  AdminBillingIdParamSchema,
  AdminRevenueExportSchema,
  AdminMatrixUpdateSchema,
  AdminPriceCloseSchema,
  AdminPriceCreateSchema,
  AdminBillingReasonSchema,
  AdminDriftResyncSchema,
  AdminSubscriptionActionSchema,
  AdminSubscriptionChangeSchema,
  AdminReconciliationExplainSchema,
  AdminReconciliationItemSchema,
  AdminUserIdParamSchema,
  AdminWebhookReplaySchema,
  AdminDisputeAcceptSchema,
  AdminDisputeDetailSchema,
  AdminDisputeEvidenceBuildSchema,
  AdminDisputeListSchema,
  AdminDisputeQuerySchema,
  AdminDisputeSchema,
  AdminDisputeSubmitSchema,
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
  AdminRefundCreateSchema,
  AdminRefundListSchema,
  AdminRefundQuerySchema,
  AdminRefundRetrySchema,
  AdminRefundSchema,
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
import { RATE_LIMIT_POLICY_EXTENSION, problemResponses } from './operation';
import type { ProblemCode } from '../errors/registry';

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
    'refund (A19: `subscription_exists`, `subscription_changed`) is refunded here. P-1301: a payment ' +
    'kept as `renewal_unmatched` may be a real renewal; its refund answers 409 ' +
    '`renewal_unmatched_review` unless `confirm_unmatched_renewal` is `true`.',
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
      'renewal_unmatched_review',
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
  description:
    'Newest first, in keyset pages (100 by default). Filters: transaction, status, reason, ' +
    'provider, initiated_by, a creation range and an amount range (P-0939). Each row names the ' +
    'member (id and nickname), the product and the provider.',
  request: { query: AdminRefundQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'The refunds.', content: body(AdminRefundListSchema) },
  },
});

// P-0939 (TRX-714, GAP-MOD10-117): A20's retry of a failed refund.
export const adminRefundRetryRoute = createRoute({
  ...common('billing.refund'),
  method: 'post',
  path: '/billing/refunds/{id}/retry',
  summary: 'Retry a failed refund (sent for approval)',
  description:
    "Rule 14, as a new refund: a second admin's approval (`billing.refund_large`); the requester " +
    'cannot approve it. Only a failed refund, not waiting for an admin (`attention`), and none ' +
    'with a retry already waiting (409 `duplicate`, naming it). On approval the same refund goes ' +
    'back to `pending` with the new approval and a new provider key, its attempts and last ' +
    'failure kept, and `billing.sync` asks the provider again; rule 15 is checked again. 409 ' +
    '`illegal_state` for a refund that is not failed or waits for an admin; 409 `store_billed` ' +
    'for an App Store purchase (rule 13).',
  request: {
    headers: IdempotencyHeadersSchema,
    params: z.object({ id: z.uuid() }),
    body: { content: body(AdminRefundRetrySchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'validation',
      'not_found',
      'store_billed',
      'illegal_state',
      'duplicate',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
      'dependency_unavailable',
    ),
    202: {
      description: 'Sent for approval; nothing is asked of the provider yet.',
      content: body(AdminApprovalAcceptedSchema),
    },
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
  description:
    'The dispute, its payment and its evidence pack. Each open writes one `member.view` audit row for the paying member (P-1042); an unknown id writes none.',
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
    '(GAP-MOD10-81, GAP-MOD10-82). The answer shows the pack, so it also writes one `member.view` ' +
    'audit row for the paying member (P-1042).',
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

// MOD-10-API-10a (P-0523): admin billing reads.
const ADMIN_READ_PROBLEMS = [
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
  ...problemResponses(...ADMIN_READ_PROBLEMS, ...extra),
  200: { description, headers: noStore, content: json(schema) },
});

export const adminBillingSubscriptionsRoute = createRoute({
  ...A19,
  path: '/billing/subscriptions',
  summary: 'Subscriptions',
  description:
    'Every subscription, newest first, filtered by member, status, provider or environment: plan, provider and its subscription id, status, period end, grace, trial, scheduled change, environment. Filtered to one member (`user_id`), each read writes one `member.view` audit row for that member (P-1042); unfiltered, it writes none.',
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
    'The money ledger, newest first, sandbox rows included and labelled: kind, status, amount, credit, charged currency, method, 3-DS, failure code, environment. Filtered to one member (`user_id`), each read writes one `member.view` audit row for that member (P-1042); unfiltered, it writes none.',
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
    "Every paid row still waiting (`fulfilment_pending_at`), oldest first, with its cause: `subscription_exists` (a web plan paid while one is live), `subscription_changed` (the subscription changed before the payment), `badge_unfulfilled` (a Black Badge paid before its fulfilment adapter), `renewal_unmatched` (a Flutterwave charge on the member's own live plan, P-1297: maybe a real renewal). `next_step` is `investigate` for `renewal_unmatched` (open `investigate_path`, the transaction's detail, before any refund) and `refund` for the rest. Each is settled through the refund form (`refund_path`, MOD-10-API-08).",
  request: { query: AdminPendingFulfilmentQuerySchema },
  responses: ok('A page of waiting payments.', AdminPendingFulfilmentPageSchema),
});

export const adminBillingInvoicesRoute = createRoute({
  ...A19,
  path: '/billing/invoices',
  summary: 'Receipts',
  description:
    'Every receipt, newest first, and whether its PDF is rendered. Filtered to one member (`user_id`), each read writes one `member.view` audit row for that member (P-1042); unfiltered, it writes none.',
  request: { query: AdminInvoicesQuerySchema },
  responses: ok('A page of receipts.', AdminInvoicePageSchema),
});

export const adminBillingInvoicePdfRoute = createRoute({
  ...A19,
  path: '/billing/invoices/{id}/pdf',
  summary: 'A receipt PDF',
  description:
    'A 300-second link to the receipt PDF in the receipts bucket. 409 `not_rendered` while it is being made; 503 where the bucket is not set. Audited `billing.invoice.download` (the invoice, with the member it belongs to); a refusal writes nothing.',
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
    'The event with its payload and processing log. Audited `billing.webhook.view` (the payload is personal data). The payload is masked by an allow-list (P-1042): a key is shown as sent only when it is a listed type, state, reference, amount or time (or a container walked key by key); every other value is `[masked]` (a null stays null), so a field a provider adds is masked until it is listed.',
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
  description:
    'The app’s trials (`trials`), newest first. Filtered to one member (`user_id`), each read writes one `member.view` audit row for that member (P-1042); unfiltered, it writes none.',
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
  // Unscoped: an admin holding `analytics.read` only in a country scope is answered `not_found`
  // by the pipeline (rule 2); the figures are global (P-0965).
  responses: ok('The rows.', AdminRevenueSchema, 'not_found'),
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
    'Always 409 `offers_disabled`: A22 is deferred (OD-01) and `offers.enabled` is false. Writes nothing. ' +
    'Takes an `Idempotency-Key` as every admin write does (P-0994).',
  request: { params: AdminBillingIdParamSchema, headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'validation',
      'offers_disabled',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    204: { description: 'Never answered while offers are disabled.' },
  },
});

// ---------------------------------------------------------------------- A19 writes (P-0524)

const WRITE_PROBLEMS = [
  ...ADMIN_READ_PROBLEMS,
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

// ---------------------------------------------------------------------- A19 subscription actions

// A web (Flutterwave) subscription's cancel, resume, pause, unpause and plan change (P-0875;
// TRX-077, TRX-650; GAP-MOD10-03; coordinator rulings of 23 Dec 2026), under
// `billing.subscriptions` (reason, re-auth). Each is handed to `billing.sync` (202), which tells
// Flutterwave first and then records it. A store-billed subscription is the member's to change in
// the store: 409 `illegal_state`, as is a state the action does not apply to, or another change
// still pending. The member is not told yet (GAP-MOD10-103: no template; production waits for it).

const SUBSCRIPTION_ACTION_TEXT = {
  cancel:
    'Cancels at the period end, as a member’s own cancel does: Flutterwave stops charging, access runs to the period end, the reason recorded is `admin_request`. Only a live plan not already cancelled.',
  resume:
    'Undoes a cancel or a scheduled downgrade before the period ends: Flutterwave charges again on the plan, and the scheduled change is dropped.',
  pause:
    'Stops charging: Flutterwave has no pause, so the subscription is cancelled there and ours is `paused` (`paused_reason` `admin`). No credit for the paused days. A subscription paused by a suspension is MOD-05’s.',
  unpause:
    'Ends an admin pause: Flutterwave charges again if it was charging, and the status before the pause comes back. A suspension’s pause is lifted by MOD-05 only.',
  change:
    'Schedules a downgrade at the period end (gold to premium), as a member’s own does. An upgrade is the member’s to pay: 409.',
} as const;

const subscriptionAction = <B extends z.ZodType>(
  action: keyof typeof SUBSCRIPTION_ACTION_TEXT,
  schema: B,
) =>
  createRoute({
    ...write('billing.subscriptions'),
    path: `/billing/subscriptions/{id}/${action}`,
    summary: `${action[0]!.toUpperCase()}${action.slice(1)} a web subscription`,
    description: `${SUBSCRIPTION_ACTION_TEXT[action]} Audited \`billing.subscription.${action}\` with the reason.`,
    request: {
      params: AdminBillingIdParamSchema,
      headers: IdempotencyHeadersSchema,
      body: { content: json(schema), required: true },
    },
    responses: {
      // `billing.subscriptions` asks for a fresh step-up (re-auth), as `billing.refund` does.
      ...problemResponses(...WRITE_PROBLEMS, 'illegal_state', 'reauth_required'),
      202: {
        description: 'The change, handed to `billing.sync`.',
        headers: noStore,
        content: json(AdminSubscriptionActionSchema),
      },
    },
  });

export const adminSubscriptionCancelRoute = subscriptionAction('cancel', AdminBillingReasonSchema);
export const adminSubscriptionResumeRoute = subscriptionAction('resume', AdminBillingReasonSchema);
export const adminSubscriptionPauseRoute = subscriptionAction('pause', AdminBillingReasonSchema);
export const adminSubscriptionUnpauseRoute = subscriptionAction(
  'unpause',
  AdminBillingReasonSchema,
);
export const adminSubscriptionChangeRoute = subscriptionAction(
  'change',
  AdminSubscriptionChangeSchema,
);

// ---------------------------------------------------------------------- A21 changes (P-0528)

const CHANGE_PROBLEMS = [
  ...WRITE_PROBLEMS,
  'reauth_required',
] as const satisfies readonly ProblemCode[];
const change = (method: 'post' | 'put') => ({
  tags: ['Admin plans and prices (A21)'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'plans.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method,
});
const accepted = {
  202: {
    description: 'Sent for approval; nothing has changed yet.',
    content: json(AdminApprovalAcceptedSchema),
  },
};

export const adminPriceCreateRoute = createRoute({
  ...change('post'),
  path: '/prices',
  summary: 'A new price version',
  description:
    'Asks for a new version of a product’s price on one provider; a second `plans.manage` holder approves it after re-authentication. On approval the open version closes and the new one opens in one transaction. The store product id is copied from the current version, never typed here: a `TBD:` placeholder stays one, so the plans routes keep hiding it (GAP-MOD10-91). Only Premium has a trial (rule 12). Audited `billing.price.create.request`, then `billing.price.create`.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminPriceCreateSchema), required: true },
  },
  responses: { ...problemResponses(...CHANGE_PROBLEMS), ...accepted },
});

export const adminPriceCloseRoute = createRoute({
  ...change('post'),
  path: '/prices/{id}/close',
  summary: 'Close a price version',
  description:
    'Asks to close an open price version (`valid_to`, inactive); approved as above. A version already closed is 409 `illegal_state`. A sold plan with no chargeable price left shows `prices: null` on the plans routes. Audited `billing.price.close.request`, then `billing.price.close`.',
  request: {
    params: AdminBillingIdParamSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminPriceCloseSchema), required: true },
  },
  responses: { ...problemResponses(...CHANGE_PROBLEMS, 'illegal_state'), ...accepted },
});

export const adminMatrixUpdateRoute = createRoute({
  ...change('put'),
  path: '/entitlements/matrix',
  summary: 'Change entitlement cells',
  description:
    'Asks to change cells of the entitlement matrix (role × key), each value of the key’s type (`null` is unlimited); approved as above. The daily cap and Spotlight cells are read-only here, owned by remote config: asking for one is 422 listing `read_only_keys` (GAP-MOD10-92). On approval the matrix version rises, so cached entitlements reload (rule 18). Audited `billing.matrix.update.request`, then `billing.matrix.update`.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminMatrixUpdateSchema), required: true },
  },
  responses: { ...problemResponses(...CHANGE_PROBLEMS), ...accepted },
});

/** Every route of this file, for the surface's mount and the documents. */
// Exports (P-0529, MOD-10-API-10d, TRX-311): queued for `exports.admin.build`, fetched through
// `/exports/{id}/download-link`. Global scope only: billing.* and analytics.* have no country
// scope, so a country-scoped admin is refused before anything is filed (GAP-MOD10-94).

export const adminBillingExportRoute = createRoute({
  ...write('billing.export'),
  path: '/billing/exports',
  summary: 'Ask for a billing export',
  description:
    'A19 "Export" (AD-06): transactions, subscriptions or invoices in a date range of at most 366 days, as CSV. Member-level data, so a second `billing.export` holder approves it after re-authentication; on approval the export is queued (module `A19`, kind `billing_<kind>`). Members appear by user id only. Audited `billing.export.request`, then `billing.export`.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminBillingExportSchema), required: true },
  },
  responses: { ...problemResponses(...CHANGE_PROBLEMS), ...accepted },
});

export const adminRevenueExportRoute = createRoute({
  ...write('analytics.export'),
  tags: ['Admin revenue reports (A23)'],
  path: '/reports/revenue/exports',
  summary: 'Ask for a revenue export',
  description:
    'A23 "Export": the daily revenue rows of `/reports/revenue` for the same range, as CSV. Aggregates only, no member rows. Needs a reason; queued at once (module `A23`, kind `revenue_daily`). Audited `billing.revenue.export`.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminRevenueExportSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    202: { description: 'The queued export.', content: json(AdminExportSchema) },
  },
});

export const ADMIN_BILLING_ROUTES = [
  adminRefundCreateRoute,
  adminRefundRetryRoute,
  adminRefundListRoute,
  adminRefundGetRoute,
  adminDisputeListRoute,
  adminDisputeGetRoute,
  adminDisputeAcceptRoute,
  adminDisputeSubmitRoute,
  adminDisputeEvidenceRoute,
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
  adminSubscriptionCancelRoute,
  adminSubscriptionResumeRoute,
  adminSubscriptionPauseRoute,
  adminSubscriptionUnpauseRoute,
  adminSubscriptionChangeRoute,
  adminPriceCreateRoute,
  adminPriceCloseRoute,
  adminMatrixUpdateRoute,
  adminBillingExportRoute,
  adminRevenueExportRoute,
] as const;

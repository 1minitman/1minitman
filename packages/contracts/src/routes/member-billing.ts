import { createRoute, z } from '@hono/zod-openapi';
import {
  CheckoutStartedSchema,
  FlutterwaveCheckoutSchema,
  FlutterwaveSubscriptionCancelSchema,
  FlutterwaveSubscriptionChangeSchema,
  FlutterwaveSubscriptionStartSchema,
  PaymentReferenceQuerySchema,
  PaymentStatusSchema,
  ProrationPreviewQuerySchema,
  ProrationPreviewSchema,
  SubscriptionCancelSchema,
  SubscriptionResumeSchema,
  SubscriptionChangeSchema,
} from '../schemas/billing';
import {
  BillingHistoryPageSchema,
  BillingRestoreSchema,
  BillingHistoryQuerySchema,
  InvoiceParamSchema,
  InvoicePdfLinkSchema,
  MemberBillingSchema,
} from '../schemas/member-billing';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { BILLING_READ_STATUSES, memberGuardProblems } from './member-guard';

// BL1 and BL2, read-only (MOD-10-API-05a, P-0510; plan §4.1; TRX-298). Every route takes the
// member access token and reads only the member's own rows (row-level security, migration 0118).

const common = {
  tags: ['Member billing'],
  security: MEMBER_TOKEN_SECURITY,
  /** 60 a minute per member (owner, 14 Dec 2026; MOD-10-DB-01). */
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.reads',
};
const json = <T>(schema: T) => ({ 'application/json': { schema } });
export const memberBillingRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/billing',
  summary: "The member's billing",
  description:
    'BL1: the plan, the live subscription and where it is billed, the banner the app shows, the ' +
    'saved web card (brand, last four and expiry only), the trial and the store link. A restricted ' +
    'or suspended member reads it too (P-1245).',
  responses: {
    ...problemResponses(...memberGuardProblems(BILLING_READ_STATUSES)),
    200: { description: 'The billing state.', content: json(MemberBillingSchema) },
  },
});

export const memberBillingHistoryRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/billing/history',
  summary: "The member's payments",
  description:
    'BL2: the money ledger, newest first, with the receipt of each row once issued. Keyset ' +
    "pages. Only the deployment's own environment: sandbox rows never show in production.",
  request: { query: BillingHistoryQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(BILLING_READ_STATUSES), 'validation'),
    200: { description: 'A page of payments.', content: json(BillingHistoryPageSchema) },
  },
});

export const memberInvoicePdfRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/invoices/{id}/pdf',
  summary: 'A receipt PDF',
  description:
    "A short-lived link to one of the member's own receipts. 404 `not_found` for any other " +
    'invoice; 409 `not_rendered` while the PDF is being made.',
  request: { params: InvoiceParamSchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(BILLING_READ_STATUSES),
      'validation',
      'not_found',
      'not_rendered',
    ),
    200: { description: 'The link.', content: json(InvoicePdfLinkSchema) },
  },
});

// Web billing through Flutterwave (MOD-10-API-04a, P-0512; plan §4.1; TRX-302). Rule 2: these
// routes answer only a web-app session (403 `web_only` unless the session's client is `web`;
// P-0593 closed GAP-MOD10-50). Nothing here takes card data: the member pays on Flutterwave's hosted checkout.

// P-0818 (MOD-10 rule 20): a missing key is 400 `idempotency_key_required` on every route here; it
// was answered but never declared, so the response check flagged it.
const IDEMPOTENT = [
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const;
const member = {
  tags: ['Member billing'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.checkout',
};
const idempotencyHeader = z.object({ 'idempotency-key': z.uuid() });

export const flutterwaveCheckoutRoute = createRoute({
  ...member,
  method: 'post',
  path: '/billing/flutterwave/checkout',
  summary: 'Pay for the Black Badge on the web (hosted checkout)',
  description:
    "Answers Flutterwave's hosted checkout URL and our opaque `tx_ref`; the member pays there and " +
    'comes back to the web app, which polls the verify route. 409 `already_paid` when the badge ' +
    'is already paid for; 403 `web_only` outside a web-app session (rule 2); 503 while web ' +
    'payments are not configured. `Idempotency-Key` is required: a retry answers the first link ' +
    '(rule 20).',
  request: {
    headers: idempotencyHeader,
    body: { content: json(FlutterwaveCheckoutSchema), required: true },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'web_only',
      'already_paid',
      'rate_limited',
      'dependency_unavailable',
      'provider_error',
      ...IDEMPOTENT,
    ),
    200: { description: 'The hosted checkout.', content: json(CheckoutStartedSchema) },
  },
});

export const flutterwaveSubscriptionRoute = createRoute({
  ...member,
  method: 'post',
  path: '/billing/flutterwave/subscription',
  summary: 'Start Premium or Gold on the web (hosted checkout)',
  description:
    'Rule 6: a verified (Black Badge) member only, else 403 `verification_required`. Rule 5: 409 ' +
    '`subscription_exists` while any live subscription exists, `on_hold` included; a store-billed ' +
    'one is changed in the store (rule 8). 403 `web_only` outside a web-app session (rule 2); 503 ' +
    "while web payments or the plan's Flutterwave payment plan are not set up. The plan starts " +
    'once the payment is verified.',
  request: {
    headers: idempotencyHeader,
    body: { content: json(FlutterwaveSubscriptionStartSchema), required: true },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'web_only',
      'verification_required',
      'subscription_exists',
      'rate_limited',
      'dependency_unavailable',
      'provider_error',
      ...IDEMPOTENT,
    ),
    200: { description: 'The hosted checkout.', content: json(CheckoutStartedSchema) },
  },
});

export const flutterwavePaymentStatusRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.reads',
  method: 'get',
  path: '/billing/flutterwave/verify',
  summary: 'Where a web payment stands',
  description:
    "For the member's own `tx_ref` only (another member's is 404). Flutterwave is asked about the " +
    'payment server-side; a successful payment is handed to `billing.sync`, which applies it after ' +
    'checking amount, currency, member and environment (GAP-MOD10-48). Poll until `succeeded` or ' +
    '`failed`.',
  request: { query: PaymentReferenceQuerySchema },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'not_found',
      'rate_limited',
      'dependency_unavailable',
      'provider_error',
    ),
    200: { description: 'The payment.', content: json(PaymentStatusSchema) },
  },
});

// MOD-10-API-04b (P-0516; rules 7, 8, 9; TRX-307): change, cancel and the renewal retry for a
// Flutterwave-billed plan. A store-billed plan is changed in the store (409 `store_billed`).
const LIVE_PLAN = ['not_found', 'store_billed'] as const;

export const flutterwaveSubscriptionChangeRoute = createRoute({
  ...member,
  method: 'post',
  path: '/billing/flutterwave/subscription/change',
  summary: 'Upgrade now or downgrade at the period end (web plan)',
  description:
    'Rule 7. An upgrade answers a hosted checkout for the new plan whose first payment is ' +
    '`due_usd_cents`: the new price less the unused part of the current plan, in seconds, rounded ' +
    'half up (TRX-079). Once that payment is verified the new plan starts and the old one stops ' +
    'renewing. A downgrade is scheduled: the current plan stops renewing, access is kept until ' +
    '`effective_at`, and the lower plan is then offered as a new checkout (GAP-MOD10-55). 402 ' +
    '`payment_declined` while a renewal has failed (retry it first); 409 `subscription_ending` once ' +
    'the plan is set to end; 422 for the current plan; 404 without a live plan; 409 `store_billed` ' +
    'for a store plan (rule 8).',
  request: {
    headers: idempotencyHeader,
    body: { content: json(FlutterwaveSubscriptionChangeSchema), required: true },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'web_only',
      'payment_declined',
      ...LIVE_PLAN,
      'subscription_ending',
      'rate_limited',
      'dependency_unavailable',
      'provider_error',
      ...IDEMPOTENT,
    ),
    200: {
      description: 'The checkout, or the scheduled change.',
      content: json(SubscriptionChangeSchema),
    },
  },
});

export const prorationPreviewRoute = createRoute({
  ...member,
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.reads',
  method: 'get',
  path: '/billing/proration-preview',
  summary: 'What changing the web plan would cost now (GD5)',
  description:
    'P-0885: the same checks and amounts as `POST /billing/flutterwave/subscription/change`, ' +
    'and nothing is started. An upgrade answers the unused credit, the new price and ' +
    '`due_usd_cents` as of `as_of` (the credit shrinks as the period runs), and ' +
    '`next_renewal_at` if paid now. A downgrade answers nothing due and `effective_at`, the end ' +
    'of the paid period. The refusals are those of the change.',
  request: { query: ProrationPreviewQuerySchema },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'web_only',
      'payment_declined',
      ...LIVE_PLAN,
      'subscription_ending',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: { description: 'The preview.', content: json(ProrationPreviewSchema) },
  },
});

export const flutterwaveSubscriptionCancelRoute = createRoute({
  ...member,
  method: 'post',
  path: '/billing/flutterwave/subscription/cancel',
  summary: 'Cancel the web plan at the period end',
  description:
    'Rule 7: the plan stops renewing and access is kept until `ends_at`. Accepted (202) and ' +
    'applied within about a minute by `billing.sync`, which cancels the subscription at ' +
    'Flutterwave and records the reasons; asking again answers the same. 404 without a live plan; ' +
    '409 `store_billed` for a store plan (rule 8); 503 when Flutterwave named no subscription for ' +
    'the plan (GAP-MOD10-56).',
  request: {
    headers: idempotencyHeader,
    body: { content: json(FlutterwaveSubscriptionCancelSchema), required: true },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(BILLING_READ_STATUSES),
      'web_only',
      ...LIVE_PLAN,
      'rate_limited',
      'dependency_unavailable',
      ...IDEMPOTENT,
    ),
    202: {
      description: 'The cancellation, as it will apply.',
      content: json(SubscriptionCancelSchema),
    },
  },
});

export const flutterwaveSubscriptionResumeRoute = createRoute({
  ...member,
  method: 'post',
  path: '/billing/flutterwave/subscription/resume',
  summary: 'Keep the web plan: undo its cancel or scheduled downgrade',
  description:
    'P-0935 (TRX-710; GAP-MOD10-115). Before the period ends, undoes the member’s cancel at the ' +
    'period end or scheduled downgrade: the plan renews at its own price and the scheduled change ' +
    'is dropped. Accepted (202) and applied within about a minute by `billing.sync`, as an ' +
    'admin’s resume is (Flutterwave is told first). 409 `illegal_state` when there is nothing to ' +
    'undo, the plan is paused, or the period has ended; 404 without a live plan; 409 ' +
    '`store_billed` for a store plan (rule 8); 503 when Flutterwave named no subscription for the ' +
    'plan (GAP-MOD10-56).',
  request: { headers: idempotencyHeader },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'web_only',
      ...LIVE_PLAN,
      'illegal_state',
      'rate_limited',
      'dependency_unavailable',
      ...IDEMPOTENT,
    ),
    202: { description: 'The undo, as it will apply.', content: json(SubscriptionResumeSchema) },
  },
});

export const flutterwavePaymentMethodRoute = createRoute({
  ...member,
  method: 'post',
  path: '/billing/flutterwave/subscription/payment-method',
  summary: 'Retry a failed renewal with a card (web plan, grace only)',
  description:
    'Rule 9. While a renewal has failed (grace), answers a hosted checkout for the plan at its ' +
    'price; the card paid with becomes the saved card and the plan renews from the payment. ' +
    'Flutterwave keeps cards only from a payment, so there is no card change without one ' +
    '(GAP-MOD10-58); outside grace, 409 `not_in_grace` (GAP-MOD10-51). 404 without a live plan; ' +
    "409 `store_billed` for a store plan (rule 8); 503 while the plan's payment plan is not set up.",
  request: { headers: idempotencyHeader },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'web_only',
      ...LIVE_PLAN,
      'not_in_grace',
      'rate_limited',
      'dependency_unavailable',
      'provider_error',
      ...IDEMPOTENT,
    ),
    200: { description: 'The hosted checkout.', content: json(CheckoutStartedSchema) },
  },
});

export const MEMBER_BILLING_ROUTES = [
  flutterwaveCheckoutRoute,
  flutterwaveSubscriptionRoute,
  flutterwavePaymentStatusRoute,
  flutterwaveSubscriptionChangeRoute,
  prorationPreviewRoute,
  flutterwaveSubscriptionCancelRoute,
  flutterwaveSubscriptionResumeRoute,
  flutterwavePaymentMethodRoute,
] as const;
export const memberBillingRestoreRoute = createRoute({
  ...common,
  /** 5 an hour per member (owner-approved, MOD-10-DB-01; GAP-MOD10-37). */
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.restore',
  method: 'post',
  path: '/billing/restore',
  summary: 'Restore store purchases',
  description:
    'BL1 "Restore purchases": the member\'s RevenueCat record is re-read by the worker within a ' +
    'minute and applied as its webhooks would be; the app re-reads BL1 on `entitlements.changed`. ' +
    'A store subscription is refreshed only if it is already known (GAP-MOD10-54). At most one ' +
    'restore runs per member per clock hour: a repeat within the hour is answered ' +
    '`already_requested` and not run again. 202 with BL1 as it stands now.',
  responses: {
    ...problemResponses(...memberGuardProblems()),
    202: { description: 'The restore is requested.', content: json(BillingRestoreSchema) },
  },
});

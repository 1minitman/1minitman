import { createRoute, z } from '@hono/zod-openapi';
import {
  CheckoutStartedSchema,
  FlutterwaveCheckoutSchema,
  FlutterwaveSubscriptionStartSchema,
  PaymentReferenceQuerySchema,
  PaymentStatusSchema,
} from '../schemas/billing';
import {
  BillingHistoryPageSchema,
  BillingHistoryQuerySchema,
  InvoiceParamSchema,
  InvoicePdfLinkSchema,
  MemberBillingSchema,
} from '../schemas/member-billing';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// BL1 and BL2, read-only (MOD-10-API-05a, P-0510; plan §4.1; TRX-298). Every route takes the
// member access token and reads only the member's own rows (row-level security, migration 0118).

const common = {
  tags: ['Member billing'],
  security: MEMBER_TOKEN_SECURITY,
  /** 60 a minute per member (owner, 14 Dec 2026; MOD-10-DB-01). */
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.reads',
};
const json = <T>(schema: T) => ({ 'application/json': { schema } });
const AUTH_PROBLEMS = ['unauthenticated', 'session_expired', 'dependency_unavailable'] as const;

export const memberBillingRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/billing',
  summary: "The member's billing",
  description:
    'BL1: the plan, the live subscription and where it is billed, the banner the app shows, the ' +
    'saved web card (brand, last four and expiry only), the trial and the store link. 403 ' +
    '`restricted` while a restriction is live.',
  responses: {
    ...problemResponses(...AUTH_PROBLEMS, 'restricted'),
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
    ...problemResponses(...AUTH_PROBLEMS, 'validation'),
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
    ...problemResponses(...AUTH_PROBLEMS, 'validation', 'not_found', 'not_rendered'),
    200: { description: 'The link.', content: json(InvoicePdfLinkSchema) },
  },
});

// Web billing through Flutterwave (MOD-10-API-04a, P-0512; plan §4.1; TRX-302). Rule 2: these
// routes answer only a web-app session (403 `web_only` unless the session's client is `web`;
// P-0593 closed GAP-MOD10-50). Nothing here takes card data: the member pays on Flutterwave's hosted checkout.

const MEMBER_GUARD = ['unauthenticated', 'session_expired', 'suspended'] as const;
const IDEMPOTENT = ['idempotency_key_reused', 'idempotency_in_progress'] as const;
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
      ...MEMBER_GUARD,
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
      ...MEMBER_GUARD,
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
      ...MEMBER_GUARD,
      'not_found',
      'rate_limited',
      'dependency_unavailable',
      'provider_error',
    ),
    200: { description: 'The payment.', content: json(PaymentStatusSchema) },
  },
});

export const MEMBER_BILLING_ROUTES = [
  flutterwaveCheckoutRoute,
  flutterwaveSubscriptionRoute,
  flutterwavePaymentStatusRoute,
] as const;

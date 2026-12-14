import { createRoute, z } from '@hono/zod-openapi';
import {
  CheckoutStartedSchema,
  FlutterwaveCheckoutSchema,
  FlutterwaveSubscriptionCancelSchema,
  FlutterwaveSubscriptionChangeSchema,
  FlutterwaveSubscriptionStartSchema,
  PaymentReferenceQuerySchema,
  PaymentStatusSchema,
  SubscriptionCancelSchema,
  SubscriptionChangeSchema,
} from '../schemas/billing';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Web billing through Flutterwave (MOD-10-API-04a, P-0512; plan §4.1; TRX-302). Rule 2: these
// routes answer only a web-app session (403 `web_only`; GAP-MOD10-50 until sessions record their
// client). Nothing here takes card data: the member pays on Flutterwave's hosted checkout.

const json = <T>(schema: T) => ({ 'application/json': { schema } });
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
      ...MEMBER_GUARD,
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
      ...MEMBER_GUARD,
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
      ...MEMBER_GUARD,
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
  flutterwaveSubscriptionCancelRoute,
  flutterwavePaymentMethodRoute,
] as const;

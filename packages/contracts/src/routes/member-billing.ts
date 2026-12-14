import { createRoute, z } from '@hono/zod-openapi';
import {
  CheckoutStartedSchema,
  FlutterwaveCheckoutSchema,
  FlutterwaveSubscriptionStartSchema,
  PaymentReferenceQuerySchema,
  PaymentStatusSchema,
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

export const MEMBER_BILLING_ROUTES = [
  flutterwaveCheckoutRoute,
  flutterwaveSubscriptionRoute,
  flutterwavePaymentStatusRoute,
] as const;

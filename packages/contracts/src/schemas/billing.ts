import { z } from '@hono/zod-openapi';

// Web billing through Flutterwave on `/v1` (MOD-10-API-04a, P-0512; MOD-10 plan §4.1, rules 2, 5,
// 6, 8, 19, 20; TRX-302). Members pay on Flutterwave's hosted checkout: these routes hand back its
// URL and never take card data (GAP-MOD10-06, closed).

export const FlutterwaveCheckoutSchema = z
  .strictObject({ product: z.literal('black_badge') })
  .openapi('FlutterwaveCheckout');

export const FlutterwaveSubscriptionStartSchema = z
  .strictObject({ plan: z.enum(['premium', 'gold']) })
  .openapi('FlutterwaveSubscriptionStart');

export const CheckoutStartedSchema = z
  .object({
    /** Flutterwave's hosted checkout; the web app redirects there. */
    checkout_url: z.url(),
    /** Our opaque payment reference; the verify route takes it. */
    tx_ref: z.string(),
  })
  .openapi('CheckoutStarted');

export const PaymentReferenceQuerySchema = z
  .object({ tx_ref: z.string().min(4).max(80) })
  .openapi('PaymentReferenceQuery');

export const PaymentStatusSchema = z
  .object({
    tx_ref: z.string(),
    /**
     * `pending` until the payment is applied (within about a minute of Flutterwave confirming it,
     * GAP-MOD10-26); `succeeded` once the purchase or plan is on the account; `failed` when
     * Flutterwave did not take the payment.
     */
    status: z.enum(['pending', 'succeeded', 'failed']),
  })
  .openapi('PaymentStatus');

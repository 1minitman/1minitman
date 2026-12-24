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

// Changing a live web plan (MOD-10-API-04b, P-0516; rules 7, 8; TRX-307). Flutterwave cannot move a
// subscription to another plan, so an upgrade is a new hosted checkout whose first payment is the
// prorated amount due (TRX-079), and a downgrade stops the current plan at the period end.

export const FlutterwaveSubscriptionChangeSchema = z
  .strictObject({ plan: z.enum(['premium', 'gold']) })
  .openapi('FlutterwaveSubscriptionChange');

export const SubscriptionChangeSchema = z
  .object({
    /** `upgrade`: pay `due_usd_cents` at `checkout_url` now. `downgrade`: scheduled, nothing to pay. */
    kind: z.enum(['upgrade', 'downgrade']),
    checkout_url: z.url().nullable(),
    tx_ref: z.string().nullable(),
    /** The new price less the unused part of the current plan (seconds, rounded half up). */
    due_usd_cents: z.number().int().nullable(),
    credit_usd_cents: z.number().int().nullable(),
    /** For a downgrade: the plan offered at `effective_at`, the end of the paid period. */
    scheduled_plan: z.enum(['premium', 'gold']).nullable(),
    effective_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .openapi('SubscriptionChange');

// GD5's preview (P-0885; TRX-660; plan §4 `GET /v1/billing/proration-preview?plan=`): what
// `POST /billing/flutterwave/subscription/change` would do now, from the same checks and amounts.

export const ProrationPreviewQuerySchema = z.object({ plan: z.enum(['premium', 'gold']) });

export const ProrationPreviewSchema = z
  .object({
    plan: z.enum(['premium', 'gold']),
    current_plan: z.enum(['premium', 'gold']),
    /** `upgrade`: `due_usd_cents` now. `downgrade`: nothing now; the lower plan at `effective_at`. */
    kind: z.enum(['upgrade', 'downgrade']),
    current_price_usd_cents: z.number().int(),
    /** The new plan's price today; null for a downgrade whose price is not set. */
    new_price_usd_cents: z.number().int().nullable(),
    /** The unused part of the current plan (seconds, rounded half up); null for a downgrade. */
    credit_usd_cents: z.number().int().nullable(),
    due_usd_cents: z.number().int().nullable(),
    /** When the amounts were worked out: the credit shrinks as the period runs. */
    as_of: z.iso.datetime({ offset: true }),
    /** Upgrade: when the new plan renews if it is paid now (one month on). */
    next_renewal_at: z.iso.datetime({ offset: true }).nullable(),
    /** Downgrade: the end of the paid period. */
    effective_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .openapi('ProrationPreview');

/** The BL3 reasons a member may give (`subscriptions.cancel_reasons`). */
export const CancelReasonSchema = z
  .enum(['cost', 'met', 'few', 'break', 'unsafe', 'other'])
  .openapi('CancelReason');

export const FlutterwaveSubscriptionCancelSchema = z
  .strictObject({ reasons: z.array(CancelReasonSchema).max(6) })
  .openapi('FlutterwaveSubscriptionCancel');

// P-0935 (TRX-710, GAP-MOD10-115): the member undoes their own cancel or scheduled downgrade.
export const SubscriptionResumeSchema = z
  .object({
    /** What was undone: a cancel at the period end, or a scheduled downgrade. */
    undid: z.enum(['cancel', 'downgrade']),
    /** The plan renews then, at its own price, once `billing.sync` has applied this. */
    renews_at: z.iso.datetime({ offset: true }),
  })
  .openapi('SubscriptionResume');

export const SubscriptionCancelSchema = z
  .object({
    /** The plan does not renew; access continues until `ends_at` (rule 7). */
    cancel_at_period_end: z.literal(true),
    ends_at: z.iso.datetime({ offset: true }),
  })
  .openapi('SubscriptionCancel');

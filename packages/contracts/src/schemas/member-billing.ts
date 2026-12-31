import { z } from '@hono/zod-openapi';
import { CursorQuerySchema, cursorPage } from './pagination';

// BL1 and BL2: a member's own billing, read-only (MOD-10-API-05a, P-0510; plan §4.1; TRX-298;
// GAP-MOD10-33..36). Every row is the member's own (row-level security, migration 0118), and no
// provider reference reaches a response: no subscription, transaction or invoice id at the store
// or Flutterwave, and never a card token (rule 19). Amounts are US cents (rule 16).

/** Where a plan is billed: the store it was bought in, or Flutterwave on the web (rule 8). */
export const BILLED_VIA = ['app_store', 'google_play', 'flutterwave'] as const;
export const BilledViaSchema = z.enum(BILLED_VIA).openapi('BilledVia');
export type BilledVia = z.infer<typeof BilledViaSchema>;

/**
 * BL1's banner, decided by the server so every client shows the same one. When several apply the
 * first in this order wins (GAP-MOD10-34): `on_hold` (the store is retrying; access paused),
 * `grace` (a renewal failed; full access until `grace_ends_at`), `trial`, `cancelled_ends_soon`
 * (cancelled, or cancelling at the period's end), `switching_down` (a lower plan from `scheduled_change_at`),
 * `active`; `none` without a live subscription.
 */
export const BILLING_BANNERS = [
  'on_hold',
  'grace',
  'trial',
  'cancelled_ends_soon',
  'switching_down',
  'active',
  'none',
] as const;
export const BillingBannerSchema = z.enum(BILLING_BANNERS).openapi('BillingBanner');
export type BillingBanner = z.infer<typeof BillingBannerSchema>;

export const MemberSubscriptionSchema = z
  .object({
    plan: z.enum(['premium', 'gold']),
    /** A live status (`uq_subs_one_live`): `cancelled` keeps access until the period ends. */
    status: z.enum(['trialing', 'active', 'grace', 'on_hold', 'cancelled', 'paused']),
    billed_via: BilledViaSchema,
    current_period_end: z.iso.datetime(),
    cancel_at_period_end: z.boolean(),
    grace_ends_at: z.iso.datetime().nullable(),
    trial_end: z.iso.datetime().nullable(),
    scheduled_plan: z.enum(['free', 'premium', 'gold']).nullable(),
    scheduled_change_at: z.iso.datetime().nullable(),
  })
  .openapi('MemberSubscription');

/** The saved web card (Flutterwave): never more than brand, last four and expiry (rule 19). */
export const MemberPaymentMethodSchema = z
  .object({
    brand: z.string().nullable(),
    last4: z
      .string()
      .regex(/^[0-9]{4}$/)
      .nullable(),
    exp_month: z.number().int().min(1).max(12).nullable(),
    exp_year: z.number().int().nullable(),
  })
  .openapi('MemberPaymentMethod');

export const MemberTrialSchema = z
  .object({
    started_at: z.iso.datetime(),
    ends_at: z.iso.datetime(),
    converted_at: z.iso.datetime().nullable(),
    cancelled_at: z.iso.datetime().nullable(),
  })
  .openapi('MemberTrial');

/** `GET /v1/me/billing`: every BL1 state from one response (plan §8 task 6). */
export const MemberBillingSchema = z
  .object({
    plan: z.enum(['free', 'premium', 'gold']),
    banner: BillingBannerSchema,
    /** The live subscription (one at most, `uq_subs_one_live`); null on the free plan. */
    subscription: MemberSubscriptionSchema.nullable(),
    /** Web-billed members only. */
    payment_method: MemberPaymentMethodSchema.nullable(),
    /** The member's Premium trial, if they ever started one. */
    trial: MemberTrialSchema.nullable(),
    /** The store's own subscription page for a store-billed plan (GAP-MOD10-08); else null. */
    store_manage_url: z.url().nullable(),
  })
  .openapi('MemberBilling');
export type MemberBilling = z.infer<typeof MemberBillingSchema>;

/** One BL2 ledger row, newest first. */
export const BillingHistoryItemSchema = z
  .object({
    id: z.uuid(),
    occurred_at: z.iso.datetime(),
    kind: z.enum([
      'purchase',
      'renewal',
      'upgrade',
      'trial_conversion',
      'refund',
      'chargeback',
      'chargeback_reversal',
    ]),
    status: z.enum([
      'pending',
      'requires_action',
      'succeeded',
      'failed',
      'refunded',
      'partially_refunded',
      'disputed',
    ]),
    /** The product's code (`black_badge`, `premium_monthly`, `gold_monthly`). */
    product: z.string(),
    billed_via: BilledViaSchema,
    amount_usd_cents: z.number().int(),
    proration_credit_usd_cents: z.number().int(),
    tax_usd_cents: z.number().int(),
    /** What the payer was charged in their currency, for reference only (rule 16). */
    charged_amount_minor: z.number().int().nullable(),
    charged_currency: z.string().nullable(),
    /** P-1331 (TRX-030, GAP-STD15-02): the charged amount pre-formatted (`$9.75`, `15000.00 NGN`); null when it cannot be formatted. */
    charged_display: z.string().nullable(),
    card_brand: z.string().nullable(),
    card_last4: z.string().nullable(),
    /** The receipt, once issued: `GET /v1/me/invoices/{id}/pdf`. */
    invoice_id: z.uuid().nullable(),
    invoice_number: z.string().nullable(),
  })
  .openapi('BillingHistoryItem');
export type BillingHistoryItem = z.infer<typeof BillingHistoryItemSchema>;

export const BillingHistoryQuerySchema = CursorQuerySchema;
export const BillingHistoryPageSchema =
  cursorPage(BillingHistoryItemSchema).openapi('BillingHistoryPage');
export type BillingHistoryPage = z.infer<typeof BillingHistoryPageSchema>;

export const InvoiceParamSchema = z.object({ id: z.uuid() });

/** A short-lived link to the receipt PDF (GAP-MOD10-36). */
export const InvoicePdfLinkSchema = z
  .object({
    url: z.url(),
    expires_at: z.iso.datetime(),
  })
  .openapi('InvoicePdfLink');
export type InvoicePdfLink = z.infer<typeof InvoicePdfLinkSchema>;

/**
 * `POST /v1/billing/restore` (MOD-10-API-05b, P-0511; TRX-299): the request is recorded and the
 * worker re-reads the member's RevenueCat record within a minute; the app re-reads BL1 on the
 * `entitlements.changed` frame. At most one restore runs per member per clock hour: `requested`
 * when this call recorded it, `already_requested` when one was already recorded this hour (it is
 * not run again). The body is BL1 as it stands now.
 */
export const BillingRestoreSchema = z
  .object({
    restore: z.enum(['requested', 'already_requested']),
    billing: MemberBillingSchema,
  })
  .openapi('BillingRestore');
export type BillingRestore = z.infer<typeof BillingRestoreSchema>;

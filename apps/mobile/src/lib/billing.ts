import {
  BILLING_BANNERS,
  BillingHistoryPageSchema,
  BillingRestoreSchema,
  InvoicePdfLinkSchema,
  MemberBillingSchema,
  MemberTrialSchema,
  TrialEligibilitySchema,
} from '@1minitman/contracts';
import { formatUsd } from '@1minitman/i18n';
import { z } from 'zod';
import { api, parseResponse } from './api';
import { dateLocale } from './format';
import { reportError } from './sentry';
import { useFlag } from '@/stores/flags';
import { useConfig } from './config';

/**
 * Plan & billing on mobile (MOD-10-MOB-03 minus BL1 and restore, P-0899): the member's own billing
 * read (`GET /v1/me/billing`, which decides the banner), the ledger and receipts (BL2), the trial
 * (BL7), and where a change is made. A store plan is changed in the store (`store_manage_url`);
 * a web plan only on the billing web app (`billing.web_app_url`, P-0901; the API's Flutterwave
 * routes answer 403 `web_only` to the app, P-0593), so the "on the web" links hide while that
 * key is not set (coordinator, 23 Dec 2026). BL1 (P-0908) shows the banner. Store purchases go
 * through `lib/store` (P-1341), and so does BL1's "Restore purchases" before it calls the API.
 */

/**
 * `GET /v1/me/billing` as the app reads it: the banner as any text, so a state the server adds
 * later cannot fail the whole read (BL1; coordinator, 23 Dec 2026). `knownBanner` says which.
 */
const MemberBillingReadSchema = MemberBillingSchema.extend({ banner: z.string() });
export type MemberBilling = z.infer<typeof MemberBillingReadSchema>;
/** `POST /v1/billing/restore` as the app reads it: BL1 inside read the same way (P-1341). */
const BillingRestoreReadSchema = BillingRestoreSchema.extend({ billing: MemberBillingReadSchema });
export type BillingRestore = z.infer<typeof BillingRestoreReadSchema>;
export type BillingBanner = (typeof BILLING_BANNERS)[number];

/**
 * The banner when the app knows it; an unknown one shows no notice and is logged as an unknown
 * kind (a new server state, not a fault in the member's data; coordinator, 23 Dec 2026).
 */
export const knownBanner = (banner: string): BillingBanner | null => {
  if ((BILLING_BANNERS as readonly string[]).includes(banner)) return banner as BillingBanner;
  reportError(new Error(`BL1: unknown billing banner kind (${banner.slice(0, 40)})`));
  return null;
};
export type MemberSubscription = NonNullable<MemberBilling['subscription']>;
export type BillingHistoryPage = z.infer<typeof BillingHistoryPageSchema>;
export type BillingHistoryItem = BillingHistoryPage['items'][number];
export type TrialEligibility = z.infer<typeof TrialEligibilitySchema>;
export type MemberTrial = z.infer<typeof MemberTrialSchema>;

export const BILLING_KEY = ['billing'] as const;
export const BILLING_HISTORY_KEY = [...BILLING_KEY, 'history'] as const;
export const TRIAL_KEY = [...BILLING_KEY, 'trial'] as const;

/** The public config key holding the billing web app's address (P-0901); null until set. */
export const BILLING_WEB_APP_KEY = 'billing.web_app_url';

/** BL3's reasons, as `subscriptions.cancel_reasons` stores them. */
export const CANCEL_REASONS = ['cost', 'met', 'few', 'break', 'unsafe', 'other'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

type Init = { params?: { path?: Record<string, string>; query?: Record<string, string> } };
type Call = (path: string, init?: Init) => Promise<{ data?: unknown }>;
export interface BillingClient {
  GET: Call;
  POST: Call;
}

export interface BillingCalls {
  billing: () => Promise<MemberBilling>;
  history: (cursor?: string | null) => Promise<BillingHistoryPage>;
  /** A short-lived link to the receipt PDF; 409 `not_rendered` while it is being made. */
  invoicePdf: (invoiceId: string) => Promise<string>;
  trial: () => Promise<TrialEligibility>;
  cancelTrial: () => Promise<MemberTrial>;
  /** BL1's "Restore purchases": the worker re-reads the store record; at most once an hour. */
  restore: () => Promise<BillingRestore>;
}

export const createBillingCalls = (client: BillingClient): BillingCalls => ({
  billing: async () =>
    parseResponse(MemberBillingReadSchema, (await client.GET('/v1/me/billing')).data),
  history: async (cursor) =>
    parseResponse(
      BillingHistoryPageSchema,
      (await client.GET('/v1/me/billing/history', cursor ? { params: { query: { cursor } } } : {}))
        .data,
    ),
  invoicePdf: async (invoiceId) =>
    parseResponse(
      InvoicePdfLinkSchema,
      (await client.GET('/v1/me/invoices/{id}/pdf', { params: { path: { id: invoiceId } } })).data,
    ).url,
  trial: async () =>
    parseResponse(TrialEligibilitySchema, (await client.GET('/v1/billing/trial')).data),
  cancelTrial: async () =>
    parseResponse(MemberTrialSchema, (await client.POST('/v1/billing/trial/cancel')).data),
  restore: async () =>
    parseResponse(BillingRestoreReadSchema, (await client.POST('/v1/billing/restore')).data),
});

export const billingCalls = createBillingCalls(api as unknown as BillingClient);

/** Whether the plan is billed by a store (changed there) or on the web (changed there). */
export const isStoreBilled = (subscription: MemberSubscription | null) =>
  subscription !== null && subscription.billed_via !== 'flutterwave';

/** The store's name for "Update payment in {store}". */
export const storeNameKey = (billedVia: MemberSubscription['billed_via']) =>
  billedVia === 'app_store' ? 'billing.store.appStore' : 'billing.store.googlePlay';

/**
 * Where the member changes their plan: the store's own page for a store plan, the billing web app
 * for a web plan; null when that address is not known (the link is then hidden).
 */
export const manageUrl = (billing: MemberBilling | undefined, webAppUrl: string | null) => {
  const subscription = billing?.subscription ?? null;
  if (!subscription) return null;
  return httpsOnly(isStoreBilled(subscription) ? (billing?.store_manage_url ?? null) : webAppUrl);
};

/**
 * The address only when it is an https URL, else null (the link is then hidden): nothing the app
 * opens outside itself may be another scheme, as the web's billing links (P-0904).
 */
export const httpsOnly = (url: string | null | undefined): string | null => {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
};

/** Whether the plan can still be cancelled (live, and not already ending). */
export const canCancel = (subscription: MemberSubscription | null) =>
  subscription !== null &&
  !subscription.cancel_at_period_end &&
  (subscription.status === 'active' || subscription.status === 'trialing');

/** `billing.grace_days` (public; seeded 7): how long a failed renewal keeps the plan. */
export const GRACE_DAYS_DEFAULT = 7;

/**
 * BL5's day in the grace period: 1 on the day the renewal failed, counted from when grace began
 * (`grace_ends_at` less `billing.grace_days`). Null outside grace. Day 8 is the lapse itself, when
 * the subscription is no longer in grace (BL6 then, MOD-10-MOB-04).
 */
export const graceDay = (
  subscription: MemberSubscription | null,
  graceDays: number,
  now: number,
): number | null => {
  if (!subscription || subscription.status !== 'grace' || !subscription.grace_ends_at) return null;
  const began = Date.parse(subscription.grace_ends_at) - graceDays * 86_400_000;
  return Math.min(graceDays, Math.max(1, Math.floor((now - began) / 86_400_000) + 1));
};

/** BL5's title by day: the board's days 1, 4 and 6 (the reminders the worker sends then). */
export const graceStage = (day: number | null) => {
  if (day === null) return null;
  if (day >= 6) return 'six' as const;
  if (day >= 4) return 'four' as const;
  return 'one' as const;
};

/** BL7's stage: the offer, a running trial, or its last day; null when there is nothing to show. */
export const trialStage = (eligibility: TrialEligibility | undefined, now: number) => {
  const trial = eligibility?.trial ?? null;
  if (trial && !trial.converted_at && Date.parse(trial.ends_at) > now) {
    if (trial.cancelled_at) return 'cancelled' as const;
    return Date.parse(trial.ends_at) - now <= 86_400_000
      ? ('lastDay' as const)
      : ('started' as const);
  }
  return eligibility?.eligible ? ('offer' as const) : null;
};

const tagOf = (locale: string) => dateLocale(locale);

/** "28 December 2026": renewal, end and trial dates, in the member's language. */
export const longDate = (iso: string, locale: string): string =>
  new Intl.DateTimeFormat(tagOf(locale), { day: 'numeric', month: 'long', year: 'numeric' }).format(
    new Date(iso),
  );

/**
 * Amounts are US cents (rule 16), in the brand format in every language: "$12.99", "$1,000.00",
 * a refund as "-$5.00" (1MM-STD-17 §6; P-1373, TRX-1148: the shared `formatUsd`, as the API, the
 * web app and the console write money). The locale is kept for the callers; the French currency
 * format is GAP-STD17-02.
 */
export const money = (cents: number, _locale?: string): string => formatUsd(Math.round(cents));

/**
 * The web checkout the app may open to buy or renew a plan (P-1110, TRX-884): `billing.web_app_url`
 * (https only), and only while `payments.flutterwave_link_out` is on. Null otherwise, and the
 * screen offers no web purchase (Apple 3.1.1, Google Play payments; MOD-10's default is off).
 * Managing a plan already billed on the web (change card, cancel, update payment) does not use it.
 */
export const usePurchaseLinkOut = (): string | null => {
  const allowed = useFlag('payments.flutterwave_link_out');
  const webApp = httpsOnly(useConfig(BILLING_WEB_APP_KEY, z.url().nullable(), null));
  return allowed ? webApp : null;
};

import {
  type AdminInvoiceSchema,
  type AdminSubscriptionDetailSchema,
  type AdminSubscriptionSchema,
  type AdminTransactionDetailSchema,
  type AdminTransactionSchema,
  REVIEW_FLAGS,
  TRIAL_FLAGS,
} from '@1minitman/contracts';
import { formatCharged, formatUsd } from '@1minitman/i18n';
import type { z } from 'zod';

// Admin spec A19's ledger (MOD-10-ADM-01, P-0888; MOD-10 plan §4.1; TRX-663; coordinator rulings
// of 23 Dec 2026): the lists' searches (what `GET /billing/{subscriptions,transactions,invoices}`
// reads, nothing more), money in US dollars, the local charge as reference only, and which
// provider bills a plan ("billedVia decides every action": a store-billed plan has no control
// that calls our server). Pure: the pages and their tests share it.

export type AdminSubscription = z.infer<typeof AdminSubscriptionSchema>;
export type AdminSubscriptionDetail = z.infer<typeof AdminSubscriptionDetailSchema>;
export type AdminTransaction = z.infer<typeof AdminTransactionSchema>;
export type AdminTransactionDetail = z.infer<typeof AdminTransactionDetailSchema>;
export type AdminInvoice = z.infer<typeof AdminInvoiceSchema>;

export const BILLING_PROVIDERS = [
  'app_store',
  'google_play',
  'flutterwave',
  'stripe',
  'crypto',
] as const;
export type BillingProvider = (typeof BILLING_PROVIDERS)[number];
export const BILLING_ENVIRONMENTS = ['production', 'sandbox'] as const;
export type BillingEnvironment = (typeof BILLING_ENVIRONMENTS)[number];

/** `subscriptions.status` [SQL]: the values the filter offers. */
export const SUBSCRIPTION_STATUSES = [
  'trialing',
  'active',
  'grace',
  'on_hold',
  'cancelled',
  'lapsed',
  'paused',
  'refunded',
  'revoked',
] as const;
/** `transactions.kind` [SQL]. */
export const TRANSACTION_KINDS = [
  'purchase',
  'renewal',
  'upgrade',
  'trial_conversion',
  'refund',
  'chargeback',
  'chargeback_reversal',
] as const;
/** `transactions.status` [SQL]. */
export const TRANSACTION_STATUSES = [
  'pending',
  'requires_action',
  'succeeded',
  'failed',
  'refunded',
  'partially_refunded',
  'disputed',
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pick = <T extends string>(list: readonly T[], value: unknown): T | undefined =>
  list.includes(value as T) ? (value as T) : undefined;

/** P-1203 (GAP-MOD10-41): the A19 list's flagged-trial filter, `any` for either flag. */
export const TRIAL_FLAG_FILTERS = ['any', ...TRIAL_FLAGS] as const;

/** P-1305 (GAP-MOD10-101): the A19 list's review-flag filter, `any` for any review flag. */
export const REVIEW_FLAG_FILTERS = ['any', ...REVIEW_FLAGS] as const;

export interface SubscriptionSearch {
  status?: (typeof SUBSCRIPTION_STATUSES)[number];
  trial_flag?: (typeof TRIAL_FLAG_FILTERS)[number];
  review_flag?: (typeof REVIEW_FLAG_FILTERS)[number];
  provider?: BillingProvider;
  environment?: BillingEnvironment;
  user_id?: string;
  /** Oldest first; newest first is the API's default. */
  oldest?: true;
}

export const subscriptionSearch = (raw: Record<string, unknown>): SubscriptionSearch => {
  const search: SubscriptionSearch = {};
  const status = pick(SUBSCRIPTION_STATUSES, raw.status);
  if (status) search.status = status;
  const provider = pick(BILLING_PROVIDERS, raw.provider);
  if (provider) search.provider = provider;
  const environment = pick(BILLING_ENVIRONMENTS, raw.environment);
  if (environment) search.environment = environment;
  const trialFlag = pick(TRIAL_FLAG_FILTERS, raw.trial_flag);
  if (trialFlag) search.trial_flag = trialFlag;
  const reviewFlag = pick(REVIEW_FLAG_FILTERS, raw.review_flag);
  if (reviewFlag) search.review_flag = reviewFlag;
  if (typeof raw.user_id === 'string' && UUID.test(raw.user_id)) search.user_id = raw.user_id;
  if (raw.oldest === true || raw.oldest === 'true') search.oldest = true;
  return search;
};

export const subscriptionQuery = (search: SubscriptionSearch, cursor?: string) => ({
  ...(search.status ? { status: search.status } : {}),
  ...(search.provider ? { provider: search.provider } : {}),
  ...(search.environment ? { environment: search.environment } : {}),
  ...(search.trial_flag ? { trial_flag: search.trial_flag } : {}),
  ...(search.review_flag ? { review_flag: search.review_flag } : {}),
  ...(search.user_id ? { user_id: search.user_id } : {}),
  sort: search.oldest ? 'created_at:asc' : 'created_at:desc',
  limit: 50,
  ...(cursor ? { cursor } : {}),
});

export interface TransactionSearch {
  status?: (typeof TRANSACTION_STATUSES)[number];
  kind?: (typeof TRANSACTION_KINDS)[number];
  provider?: BillingProvider;
  environment?: BillingEnvironment;
  user_id?: string;
  subscription_id?: string;
  oldest?: true;
}

export const transactionSearch = (raw: Record<string, unknown>): TransactionSearch => {
  const search: TransactionSearch = {};
  const status = pick(TRANSACTION_STATUSES, raw.status);
  if (status) search.status = status;
  const kind = pick(TRANSACTION_KINDS, raw.kind);
  if (kind) search.kind = kind;
  const provider = pick(BILLING_PROVIDERS, raw.provider);
  if (provider) search.provider = provider;
  const environment = pick(BILLING_ENVIRONMENTS, raw.environment);
  if (environment) search.environment = environment;
  if (typeof raw.user_id === 'string' && UUID.test(raw.user_id)) search.user_id = raw.user_id;
  if (typeof raw.subscription_id === 'string' && UUID.test(raw.subscription_id)) {
    search.subscription_id = raw.subscription_id;
  }
  if (raw.oldest === true || raw.oldest === 'true') search.oldest = true;
  return search;
};

export const transactionQuery = (search: TransactionSearch, cursor?: string) => ({
  ...(search.status ? { status: search.status } : {}),
  ...(search.kind ? { kind: search.kind } : {}),
  ...(search.provider ? { provider: search.provider } : {}),
  ...(search.environment ? { environment: search.environment } : {}),
  ...(search.user_id ? { user_id: search.user_id } : {}),
  ...(search.subscription_id ? { subscription_id: search.subscription_id } : {}),
  sort: search.oldest ? 'occurred_at:asc' : 'occurred_at:desc',
  limit: 50,
  ...(cursor ? { cursor } : {}),
});

export interface InvoiceSearch {
  user_id?: string;
  oldest?: true;
}

export const invoiceSearch = (raw: Record<string, unknown>): InvoiceSearch => {
  const search: InvoiceSearch = {};
  if (typeof raw.user_id === 'string' && UUID.test(raw.user_id)) search.user_id = raw.user_id;
  if (raw.oldest === true || raw.oldest === 'true') search.oldest = true;
  return search;
};

export const invoiceQuery = (search: InvoiceSearch, cursor?: string) => ({
  ...(search.user_id ? { user_id: search.user_id } : {}),
  sort: search.oldest ? 'issued_at:asc' : 'issued_at:desc',
  limit: 50,
  ...(cursor ? { cursor } : {}),
});

/** A filter narrows the list (beyond the order): the empty state says so. */
export const isFiltered = (search: object) =>
  Object.entries(search).some(([key, value]) => key !== 'oldest' && value !== undefined);

/**
 * US cents in the brand format, two decimals and thousands grouped, never summed across currencies
 * ("$9.75", "$1,000.00", "-$1.67"): the shared `formatUsd` (P-1373, TRX-1148; owner, 31 Dec 2026),
 * so the console writes money as the API, the web app and the app do.
 */
export const usd = (cents: number) => formatUsd(Math.round(cents));

/** The same amount in words, for a screen reader ("9 dollars 75 cents"). */
export const usdWords = (cents: number) => {
  const whole = Math.floor(Math.abs(cents) / 100);
  const rest = Math.abs(cents) % 100;
  const sign = cents < 0 ? 'minus ' : '';
  return `${sign}${whole} ${whole === 1 ? 'dollar' : 'dollars'} ${rest} ${rest === 1 ? 'cent' : 'cents'}`;
};

/**
 * The local charge as the provider took it, for reference only (never summed): the shared
 * `formatCharged` (P-1373), so it reads as the API's `charged_display` does: the amount by the
 * currency's own ISO 4217 exponent, the whole part grouped, then the code ("15,600.00 NGN",
 * "1,200 JPY", "1.250 KWD"). Nothing when either is missing or the code is not a known currency.
 */
export const chargedText = (minor: number | null, currency: string | null) =>
  formatCharged(minor, currency);

/** "billedVia decides every action": the stores bill these, so our server changes nothing. */
export const isStoreBilled = (provider: string) =>
  provider === 'app_store' || provider === 'google_play';

/** The last 8 characters of an id: the short form A09 and A19 show. */
export const shortId = (id: string) => id.slice(-8);

import { DEFAULT_LOCALE, translate } from '@1minitman/i18n';
import {
  AdminPriceCreateSchema,
  type AdminPlansSchema,
  type AdminPricesSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { MessageKey } from './i18n';
import { LIMITS } from './rbac';
import { centsOf } from './refunds';

// Admin spec A21 "Plans and prices" (MOD-10-ADM-03, P-1209; MOD-10 plan §3.4 and §8): the plan
// rows read-only, and the price versions with a new version or a close sent for a second
// `plans.manage` holder's approval. A new version names its product and provider from the
// versions the API lists (no free text), its amount in dollars sent once as whole cents, and a
// trial only for Premium (rule 12). It never carries a store product id: the API copies the
// current version's (GAP-MOD10-91), so a `TBD:` placeholder ("Not set") stays one. A lower amount
// is a warning, not a refusal. Pure: the pages and their tests share it.

export type AdminPlan = z.infer<typeof AdminPlansSchema>['items'][number];
export type AdminPrice = z.infer<typeof AdminPricesSchema>['items'][number];
export type PriceProvider = z.infer<typeof AdminPriceCreateSchema>['provider'];

/** The providers a new version may name: the create body's own list. */
export const PRICE_PROVIDERS = AdminPriceCreateSchema.shape.provider.options;
/** The trial's bounds, from the create body (0 to 30 days). */
export const TRIAL_DAYS = {
  min: AdminPriceCreateSchema.shape.trial_days.minValue ?? 0,
  max: AdminPriceCreateSchema.shape.trial_days.maxValue ?? 30,
};

/** `/revenue/prices` search: every version with `history`, the current ones otherwise. */
export const pricesSearch = (raw: Record<string, unknown>): { history?: true } =>
  raw.history === true || raw.history === 'true' ? { history: true } : {};

/** A catalogue message, or undefined when the catalogue has no such key. */
const known = (key: string): string | undefined =>
  translate(DEFAULT_LOCALE, key as MessageKey) as string | undefined;

/** A plan's name through its `name_key`, or the key itself when the catalogue has no text. */
export const planName = (plan: Pick<AdminPlan, 'name_key'>) =>
  known(plan.name_key) ?? plan.name_key;

/** A product's name (`product.<code>`), or its code when the catalogue has no text. */
export const productName = (product: string) => known(`product.${product}`) ?? product;

/** The prefix the store product id of a product not yet made carries ("Not set"; OD-12). */
export const TBD_PREFIX = 'TBD:';
export const isTbd = (providerProductId: string) => providerProductId.startsWith(TBD_PREFIX);

/** An open version: no end yet. Only an open version can be closed. */
export const isOpen = (price: Pick<AdminPrice, 'valid_to'>) => price.valid_to === null;

/**
 * The plan a product belongs to, as the prices list gives it (`products.plan_code`; null for the
 * Black Badge, and for a product the list does not hold). Only Premium has a trial (rule 12).
 */
export const planOfProduct = (prices: readonly AdminPrice[], product: string): AdminPrice['plan'] =>
  prices.find((price) => price.product === product)?.plan ?? null;

/** Whether a new version of the product takes a trial: Premium's only (rule 12). */
export const hasTrial = (prices: readonly AdminPrice[], product: string) =>
  planOfProduct(prices, product) === 'premium';

/** The products that have a price version, in the order they first appear. */
export const productOptions = (prices: readonly AdminPrice[]): string[] => [
  ...new Set(prices.map((price) => price.product)),
];

/** The providers a product has a version on (the API versions only those), in the body's order. */
export const providerOptions = (
  prices: readonly AdminPrice[],
  product: string,
): PriceProvider[] => {
  const on = new Set(prices.filter((price) => price.product === product).map((p) => p.provider));
  return PRICE_PROVIDERS.filter((provider) => on.has(provider));
};

/** The version a new one replaces: the open one with the highest version, if any. */
export const currentPrice = (
  prices: readonly AdminPrice[],
  product: string,
  provider: string,
): AdminPrice | undefined =>
  prices
    .filter((price) => price.product === product && price.provider === provider && isOpen(price))
    .sort((a, b) => b.version - a.version)[0];

/**
 * The trial days a new version starts from: the current version's. The new version is written with
 * the trial days sent, so starting from 0 would drop a Premium trial on an amount-only change
 * (review of #1163).
 */
export const startingTrialDays = (current: AdminPrice | undefined): string =>
  String(current?.trial_days ?? 0);

/** True when the new amount is lower than the current one (a warning; the API allows it). */
export const isLower = (cents: number | undefined, current: AdminPrice | undefined) =>
  cents !== undefined && current !== undefined && cents < current.amount_usd_cents;

export interface PriceDraft {
  product: string;
  provider: PriceProvider | '';
  amount: string;
  trialDays: string;
  approverId: string;
  reason: string;
}

export const emptyPriceDraft = (): PriceDraft => ({
  product: '',
  provider: '',
  amount: '',
  trialDays: '0',
  approverId: '',
  reason: '',
});

export type PriceField = 'product' | 'provider' | 'amount' | 'trial_days' | 'reason';

const WHOLE = /^\d{1,2}$/;

/** The trial in days, when it is a whole number within the body's bounds. */
export const trialDaysOf = (text: string): number | undefined => {
  const value = text.trim();
  if (!WHOLE.test(value)) return undefined;
  const days = Number(value);
  return days >= TRIAL_DAYS.min && days <= TRIAL_DAYS.max ? days : undefined;
};

/** The draft's errors, in the form's order; none means it can be sent. `trial`: see `hasTrial`. */
export const priceErrors = (
  draft: PriceDraft,
  trial: boolean,
): { field: PriceField; message: MessageKey }[] => {
  const errors: { field: PriceField; message: MessageKey }[] = [];
  if (draft.product === '') errors.push({ field: 'product', message: 'admin.plans.error_product' });
  if (draft.provider === '') {
    errors.push({ field: 'provider', message: 'admin.plans.error_provider' });
  }
  const cents = centsOf(draft.amount);
  if (cents === undefined || cents <= 0) {
    errors.push({ field: 'amount', message: 'admin.billing.refund_amount_invalid' });
  }
  if (trial && trialDaysOf(draft.trialDays) === undefined) {
    errors.push({ field: 'trial_days', message: 'admin.plans.error_trial_days' });
  }
  const reason = [...draft.reason.trim()].length;
  if (reason < LIMITS.reason.min || reason > LIMITS.reason.max) {
    errors.push({ field: 'reason', message: 'admin.billing.reason_error' });
  }
  return errors;
};

export type PriceCreateBody = z.infer<typeof AdminPriceCreateSchema>;

/**
 * The create body of a valid draft: whole cents, a trial only for Premium (0 otherwise), the
 * approver when one is named. Never a store product id.
 */
export const priceBody = (draft: PriceDraft, trial: boolean): PriceCreateBody => ({
  product: draft.product,
  provider: draft.provider as PriceProvider,
  amount_usd_cents: centsOf(draft.amount) ?? 0,
  trial_days: trial ? (trialDaysOf(draft.trialDays) ?? 0) : 0,
  reason: draft.reason.trim(),
  ...(draft.approverId ? { approver_id: draft.approverId } : {}),
});

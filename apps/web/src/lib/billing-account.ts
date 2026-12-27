// MOD-10-WEB-02a (P-0904; TRX-679): BL1 and BL2 on the web, read only. Pure rules, no React.
//
// BL1 reads `GET /v1/me/billing`, BL2 `GET /v1/me/billing/history`; the API decides the banner
// and the history rows, so this file only words and formats them. Both are shown whatever
// `payments.flutterwave_web` says: the flag gates payment actions only (coordinator, 23 Dec 2026).

import { formatMediumDate, formattingLocale, formatUsd, type Locale } from '@1minitman/i18n';
import type { MessageKey } from './i18n';
import { activeLocale } from './locale';

/** The banners of `GET /v1/me/billing` (`BillingBanner`). */
export type Banner =
  'on_hold' | 'grace' | 'trial' | 'cancelled_ends_soon' | 'switching_down' | 'active' | 'none';

/** The parts of `MemberBilling` BL1 reads. */
export interface BillingSummary {
  plan: 'free' | 'premium' | 'gold';
  banner: Banner;
  subscription: {
    plan: 'premium' | 'gold';
    billed_via: 'app_store' | 'google_play' | 'flutterwave';
    current_period_end: string;
    grace_ends_at: string | null;
    trial_end: string | null;
    scheduled_plan: 'free' | 'premium' | 'gold' | null;
    scheduled_change_at: string | null;
  } | null;
  payment_method: {
    brand: string | null;
    last4: string | null;
    exp_month: number | null;
    exp_year: number | null;
  } | null;
  trial: { ends_at: string } | null;
  store_manage_url: string | null;
}

/**
 * Only an https link leaves this app: the hosted checkout, the store's manage page and a receipt
 * (review of #874). The host is not pinned: the link comes from our own API.
 */
export const isHttpsUrl = (value: string | null | undefined): value is string => {
  if (!value) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * "23 Dec 2026": the medium date of the active locale (1MM-STD-17 §6, `formatMediumDate`), in the
 * member's own time zone (the browser's when none is given).
 */
export const dayOf = (iso: string, timeZone?: string, locale: Locale = activeLocale()) =>
  formatMediumDate(
    new Date(iso),
    locale,
    timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );

/**
 * "$2.50": USD cents in the brand format, two decimals in every locale (1MM-STD-04 §17,
 * 1MM-STD-17 §6 `formatUsd`). A fraction of a cent rounds to the nearest cent.
 */
export const usd = (cents: number) => formatUsd(Math.round(cents));

/**
 * What the card was charged in its own currency, when that is not USD: "NGN 3,750.00" from
 * minor units, with that currency's own number of decimals, in the active locale's formatting
 * locale (en-NG for English and Naijá). Null when there is nothing to add
 * or the currency is not one Intl knows.
 */
export const charged = (minor: number | null, currency: string | null): string | null => {
  if (minor === null || !currency || currency.toUpperCase() === 'USD') return null;
  try {
    const format = new Intl.NumberFormat(formattingLocale(activeLocale()), {
      style: 'currency',
      currency: currency.toUpperCase(),
      currencyDisplay: 'code',
    });
    const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
    return format.format(minor / 10 ** digits);
  } catch {
    return null;
  }
};

/** BL1's banner line: the catalogue key, its tone and the date it names. Null for `none`. */
export interface BannerLine {
  key: MessageKey;
  tone: 'info' | 'success' | 'warning';
  values: Record<string, string>;
}

export const bannerLineOf = (
  billing: BillingSummary,
  planName: (plan: 'free' | 'premium' | 'gold') => string,
  timeZone?: string,
): BannerLine | null => {
  const subscription = billing.subscription;
  const day = (iso: string | null | undefined) => (iso ? dayOf(iso, timeZone) : '');
  switch (billing.banner) {
    case 'active':
      return {
        key: 'web.billing.banner.active',
        tone: 'success',
        values: { date: day(subscription?.current_period_end) },
      };
    case 'cancelled_ends_soon':
      return {
        key: 'web.billing.banner.cancelled',
        tone: 'info',
        values: { date: day(subscription?.current_period_end) },
      };
    case 'grace':
      return {
        key: 'web.billing.banner.grace',
        tone: 'warning',
        values: { date: day(subscription?.grace_ends_at ?? subscription?.current_period_end) },
      };
    case 'trial':
      return {
        key: 'web.billing.banner.trial',
        tone: 'info',
        values: { date: day(subscription?.trial_end ?? billing.trial?.ends_at) },
      };
    case 'switching_down':
      return {
        key: 'web.billing.banner.switching',
        tone: 'info',
        values: {
          plan: planName(subscription?.scheduled_plan ?? 'free'),
          date: day(subscription?.scheduled_change_at ?? subscription?.current_period_end),
        },
      };
    case 'on_hold':
      // No BL1 board for on hold yet (GAP-MOD10-11): the store is retrying the payment.
      return { key: 'web.billing.banner.onHold', tone: 'warning', values: {} };
    default:
      return null;
  }
};

/** "Visa •••• 4242 · Expires 08/28", or null when the card has no last four. */
export const cardLineOf = (method: BillingSummary['payment_method']) => {
  if (!method?.last4) return null;
  const brand = method.brand ? method.brand.charAt(0).toUpperCase() + method.brand.slice(1) : '';
  const expiry =
    method.exp_month && method.exp_year
      ? `${String(method.exp_month).padStart(2, '0')}/${String(method.exp_year % 100).padStart(2, '0')}`
      : null;
  return { brand, last4: method.last4, expiry };
};

/** A store-billed plan is changed in the store, not here. */
export const isStoreBilled = (billing: BillingSummary) =>
  billing.subscription !== null && billing.subscription.billed_via !== 'flutterwave';

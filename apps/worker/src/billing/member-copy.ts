import { isLocale, translate, type Locale, type MessageKey } from '@1minitman/i18n';

// The words the billing notices fill in for a member (P-1083, TRX-859): a plan's name from
// `plan.*` and a store's from `billing.store.*`, in the member's own locale (`users.locale`), as
// the argument contract says (`notification-copy.ts`: "A plan’s name, from plan.* in the member’s
// locale"). A locale that is not one reads as English.

const PLAN_KEYS: Record<string, MessageKey> = {
  free: 'plan.free',
  premium: 'plan.premium',
  gold: 'plan.gold',
};

const STORE_KEYS: Record<string, MessageKey> = {
  app_store: 'billing.store.appStore',
  google_play: 'billing.store.googlePlay',
};

/** The member's locale as an app locale; English when the stored value is not one. */
export const memberLocale = (value: unknown): Locale => (isLocale(value) ? value : 'en');

/** A plan's name in the member's locale ("Gold"); the code itself if the catalogue lacks it. */
export const planName = (plan: string, locale: unknown): string => {
  const key = Object.hasOwn(PLAN_KEYS, plan) ? PLAN_KEYS[plan] : undefined;
  return key ? translate(memberLocale(locale), key) : plan;
};

/** Where a plan is billed, in the member's locale ("the App Store"); else the provider's code. */
export const storeName = (provider: string, locale: unknown): string => {
  const key = Object.hasOwn(STORE_KEYS, provider) ? STORE_KEYS[provider] : undefined;
  return key ? translate(memberLocale(locale), key) : provider;
};

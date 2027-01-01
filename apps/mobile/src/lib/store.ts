import { NativeModules, Platform, type PlatformOSType } from 'react-native';
import type PurchasesModule from 'react-native-purchases';
import type { PurchasesPackage, PurchasesStoreProduct } from 'react-native-purchases';
import { create } from 'zustand';
import type { PlanList } from '@1minitman/contracts';
import type { BillingCalls, MemberBilling } from './billing';
import { env } from './env';

/**
 * P-1341 (TRX-1116, MOD-10-MOB-01): the App Store and Google Play purchase, through RevenueCat.
 *
 * The SDK is reached only through here, and only when both hold: this platform's public SDK key is
 * set (`EXPO_PUBLIC_REVENUECAT_IOS_KEY` / `_ANDROID_KEY`), and the build carries the native module.
 * Builds made before the SDK was added lack the module, and a build with no key has no store
 * account: in both the pay steps stay "unavailable", as before (GAP-MOD10-122).
 *
 * RevenueCat's app user id is the member's id (TRX-296): the API's webhook and sync read it that
 * way, so the SDK is configured only once a member is signed in, and never makes an anonymous
 * buyer of its own.
 */
export type Purchases = typeof PurchasesModule;

/** This platform's SDK key: iOS and Android each have their own; elsewhere none. */
export const storeKeyFor = (
  os: PlatformOSType,
  keys: { ios?: string; android?: string },
): string | undefined => (os === 'ios' ? keys.ios : os === 'android' ? keys.android : undefined);

const storeKey = () =>
  storeKeyFor(Platform.OS, { ios: env.revenueCatIosKey, android: env.revenueCatAndroidKey });

let loaded: Purchases | null | undefined;

/** The SDK, or null when this build or this setup has no store purchase. Looked up once. */
export const storeSdk = (): Purchases | null => {
  if (loaded !== undefined) return loaded;
  if (!storeKey() || !NativeModules.RNPurchases) {
    loaded = null;
    return loaded;
  }
  // Required here, not imported at the top: nothing of the SDK runs in a build without it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  loaded = (require('react-native-purchases') as { default: Purchases }).default;
  return loaded;
};

/** Whether the pay steps can offer the store sheet in this build. */
export const storeAvailable = (): boolean => storeSdk() !== null;

let configured = false;
let member: string | null = null;

/**
 * The member the SDK is signed in as, for screens to wait on: a link that opens P5 at a cold start
 * can render before the session's member reaches the SDK (reviewer, #1284).
 */
export const useStoreMember = create<{ id: string | null }>()(() => ({ id: null }));
const setMember = (id: string | null) => {
  member = id;
  useStoreMember.setState({ id });
};

/**
 * The signed-in member is the store's buyer: the first time, the SDK is configured with their id;
 * after a sign-out, the next member logs in. Safe to call again for the same member.
 */
export const storeSignIn = async (memberId: string): Promise<void> => {
  const sdk = storeSdk();
  const key = storeKey();
  if (!sdk || !key || member === memberId) return;
  if (!configured) {
    sdk.configure({ apiKey: key, appUserID: memberId });
    configured = true;
  } else {
    await sdk.logIn(memberId);
  }
  setMember(memberId);
};

/**
 * Sign-out: the SDK lets go of the member, so nothing the next person does is bought or restored
 * in their name. A failure here (no network) is not the member's problem: the next sign-in logs
 * the next member in by id all the same.
 */
export const storeSignOut = async (): Promise<void> => {
  const sdk = storeSdk();
  if (!sdk || member === null) return;
  setMember(null);
  try {
    await sdk.logOut();
  } catch {
    // The SDK refuses to log out an anonymous user; there is nothing of the member's left.
  }
};

/** The member the SDK is set up for, if any (for the pay steps and restore). */
export const storeMember = (): string | null => member;

export type RestoreOutcome =
  | { kind: 'requested' | 'already_requested'; billing: MemberBilling }
  /** The store did not answer (no network, no store account): nothing was asked of the API. */
  | { kind: 'store_failed' };

/**
 * BL1's "Restore purchases" (MOD-10 §7: it "calls the API"): the SDK first sends the store's
 * receipts on this device to RevenueCat, then the API asks the worker to re-read the member's
 * record (at most once an hour). An API refusal is thrown, for the screen's own error line.
 */
export const restoreStorePurchases = async (
  calls: Pick<BillingCalls, 'restore'>,
): Promise<RestoreOutcome> => {
  const sdk = storeSdk();
  if (!sdk || member === null) return { kind: 'store_failed' };
  try {
    await sdk.restorePurchases();
  } catch {
    return { kind: 'store_failed' };
  }
  const answer = await calls.restore();
  return { kind: answer.restore, billing: answer.billing };
};

/** The store this platform buys through, as `GET /v1/plans` names its prices. */
export const storeProviderFor = (os: PlatformOSType) =>
  os === 'ios' ? 'app_store' : os === 'android' ? 'google_play' : null;

/**
 * P-1341 part 2 (coordinator's ruling, 31 Dec 2026; MOD-10 §6): the RevenueCat package that sells
 * a plan is named `<plan code>_<interval>` in the current offering (`premium_month`), and
 * `<plan code>_<interval>_trial` for the trial product (part 3). The owner names the packages so
 * when loading the store products.
 */
export const packageIdFor = (plan: string, interval: string, trial = false) =>
  `${plan}_${interval}${trial ? '_trial' : ''}`;

/**
 * The package to sell `plan` with, or null: the plan must have a live price in this platform's
 * store in `GET /v1/plans` (none while its product id is a placeholder, GAP-MOD10-30), and the
 * current offering a package named for it. Either missing: the plan is not offered (unavailable).
 */
export const storePackageFor = async (
  plan: string,
  plans: PlanList,
  os: PlatformOSType = Platform.OS,
  trial = false,
): Promise<PurchasesPackage | null> => {
  const sdk = storeSdk();
  const provider = storeProviderFor(os);
  if (!sdk || !provider || member === null) return null;
  const price = plans.plans
    .find((entry) => entry.code === plan)
    ?.prices?.find((entry) => entry.provider === provider && entry.interval !== 'none');
  if (!price) return null;
  const offerings = await sdk.getOfferings();
  const id = packageIdFor(plan, price.interval, trial);
  return offerings.current?.availablePackages.find((entry) => entry.identifier === id) ?? null;
};

export type BuyOutcome =
  /** The store took the payment; the plan arrives with the webhook (poll, then P6 or GD6). */
  | { kind: 'paid' }
  /** The member closed the sheet: back to ready, no error. */
  | { kind: 'cancelled' }
  /** Ask to Buy, or a Play payment still being made: the plan starts once it is approved. */
  | { kind: 'pending' }
  /** Not paid: why, for the line under the button. */
  | { kind: 'declined'; why: 'network' | 'other_account' | 'other' };

// RevenueCat's error codes (PURCHASES_ERROR_CODE), as the SDK rejects with them.
const CANCELLED = '1';
const RECEIPT_IN_USE = '7';
const NETWORK = '10';
const PENDING = '20';

/** The store sheet for `pack`; never queued, never retried by itself (MOD-10 §7). */
export const storeBuy = async (pack: PurchasesPackage): Promise<BuyOutcome> => {
  const sdk = storeSdk();
  if (!sdk || member === null) return { kind: 'declined', why: 'other' };
  try {
    await sdk.purchasePackage(pack);
    return { kind: 'paid' };
  } catch (thrown) {
    const error = thrown as { code?: string; userCancelled?: boolean | null };
    if (error.userCancelled || error.code === CANCELLED) return { kind: 'cancelled' };
    if (error.code === PENDING) return { kind: 'pending' };
    if (error.code === NETWORK) return { kind: 'declined', why: 'network' };
    // The store account already pays for another member (MOD-10's test list).
    if (error.code === RECEIPT_IN_USE) return { kind: 'declined', why: 'other_account' };
    return { kind: 'declined', why: 'other' };
  }
};

/** A trial's length as the store states it: "1 month" stays a month, never 30 days (P-1364). */
export type TrialUnit = 'day' | 'week' | 'month' | 'year';
export type TrialPeriod = { unit: TrialUnit; count: number };

const UNITS: Record<string, TrialUnit> = { DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year' };

/**
 * The free trial the store itself would give on this product, in the store's own unit; null when
 * it has none. The store decides the offer, not the API (reviewer, #1285): on iOS the product's
 * introductory price when it is free; on Google Play the default option's free phase, which Play
 * includes only for an account that can have it. A period repeated over several cycles is counted
 * in its unit (3 cycles of 1 week: 3 weeks).
 */
export const storeTrialPeriod = (
  product: PurchasesStoreProduct,
  os: PlatformOSType = Platform.OS,
): TrialPeriod | null => {
  if (os === 'ios') {
    const intro = product.introPrice;
    const unit = intro ? UNITS[intro.periodUnit] : undefined;
    if (!intro || intro.price !== 0 || !unit) return null;
    const count = intro.periodNumberOfUnits * Math.max(1, intro.cycles);
    return count > 0 ? { unit, count } : null;
  }
  const free = product.defaultOption?.freePhase;
  const unit = free ? UNITS[free.billingPeriod.unit] : undefined;
  if (!free || !unit) return null;
  const count = free.billingPeriod.value * Math.max(1, free.billingCycleCount ?? 1);
  return count > 0 ? { unit, count } : null;
};

// INTRO_ELIGIBILITY_STATUS_ELIGIBLE.
const INTRO_ELIGIBLE = 2;

/**
 * Whether this store account can still have the product's trial. iOS asks the store (one trial per
 * Apple ID and subscription group); on Play the free phase is only offered when it can be had.
 * Unknown or a failed check: no.
 */
export const storeTrialEligible = async (
  product: PurchasesStoreProduct,
  os: PlatformOSType = Platform.OS,
): Promise<boolean> => {
  if (os !== 'ios') return true;
  const sdk = storeSdk();
  if (!sdk || member === null) return false;
  try {
    const answer = await sdk.checkTrialOrIntroductoryPriceEligibility([product.identifier]);
    return answer[product.identifier]?.status === INTRO_ELIGIBLE;
  } catch {
    return false;
  }
};

/** For tests: forget the lookup and the identity. */
export const resetStoreForTests = () => {
  loaded = undefined;
  configured = false;
  setMember(null);
};

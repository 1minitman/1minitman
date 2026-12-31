import { NativeModules, Platform, type PlatformOSType } from 'react-native';
import type PurchasesModule from 'react-native-purchases';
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
  member = memberId;
};

/**
 * Sign-out: the SDK lets go of the member, so nothing the next person does is bought or restored
 * in their name. A failure here (no network) is not the member's problem: the next sign-in logs
 * the next member in by id all the same.
 */
export const storeSignOut = async (): Promise<void> => {
  const sdk = storeSdk();
  if (!sdk || member === null) return;
  member = null;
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

/** For tests: forget the lookup and the identity. */
export const resetStoreForTests = () => {
  loaded = undefined;
  configured = false;
  member = null;
};

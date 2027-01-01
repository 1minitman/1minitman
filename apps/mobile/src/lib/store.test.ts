import { NativeModules } from 'react-native';
import {
  packageIdFor,
  resetStoreForTests,
  restoreStorePurchases,
  storeAvailable,
  storeBuy,
  storeKeyFor,
  storeMember,
  storePackageFor,
  storeProviderFor,
  storeSdk,
  storeSignIn,
  storeSignOut,
  storeTrialPeriod,
  storeTrialEligible,
  useStoreMember,
} from './store';

// P-1341 (TRX-1116): the store SDK is reached only with a key and the native module, and its
// buyer is always the signed-in member. The SDK is a mock: no store, no RevenueCat, no keys.

const mockEnv: { revenueCatIosKey?: string; revenueCatAndroidKey?: string } = {};
// A getter: the mock is made while the imports above load, before `mockEnv` has a value.
jest.mock('./env', () => ({
  get env() {
    return mockEnv;
  },
}));

const mockSdk = {
  configure: jest.fn(),
  logIn: jest.fn(async () => ({})),
  logOut: jest.fn(async () => ({})),
  restorePurchases: jest.fn(async () => ({})),
  getOfferings: jest.fn(),
  purchasePackage: jest.fn(),
  checkTrialOrIntroductoryPriceEligibility: jest.fn(),
};
jest.mock('react-native-purchases', () => ({ __esModule: true, default: mockSdk }));

const MEMBER = '01a2c85b-337c-7201-9062-8e3498c68722';
const OTHER = '01a2c85b-356c-7958-9b64-bf90fceb8733';
const native = NativeModules as { RNPurchases?: object };
const billing = { banner: 'none', subscription: null } as never;

beforeEach(() => {
  resetStoreForTests();
  mockEnv.revenueCatIosKey = 'appl_public_test';
  mockEnv.revenueCatAndroidKey = 'goog_public_test';
  native.RNPurchases = {};
});
afterEach(() => {
  delete native.RNPurchases;
});

test('each platform reads its own key; other platforms have none', () => {
  const keys = { ios: 'appl_x', android: 'goog_x' };
  expect(storeKeyFor('ios', keys)).toBe('appl_x');
  expect(storeKeyFor('android', keys)).toBe('goog_x');
  expect(storeKeyFor('web', keys)).toBeUndefined();
});

describe('the SDK is used only with a key and the native module', () => {
  test('both there: the SDK', () => {
    expect(storeSdk()).toBe(mockSdk);
    expect(storeAvailable()).toBe(true);
  });

  test('no key for this platform: none (the pay steps stay unavailable)', () => {
    mockEnv.revenueCatIosKey = undefined;
    mockEnv.revenueCatAndroidKey = undefined;
    expect(storeSdk()).toBeNull();
    expect(storeAvailable()).toBe(false);
  });

  test('a build made before the SDK (no native module): none, and nothing of the SDK runs', async () => {
    delete native.RNPurchases;
    expect(storeAvailable()).toBe(false);
    await storeSignIn(MEMBER);
    await storeSignOut();
    expect(await restoreStorePurchases({ restore: jest.fn() })).toEqual({ kind: 'store_failed' });
    expect(mockSdk.configure).not.toHaveBeenCalled();
  });
});

describe("the store's buyer is the signed-in member (TRX-296)", () => {
  test('configured once with the member id, never anonymous; the same member again does nothing', async () => {
    await storeSignIn(MEMBER);
    await storeSignIn(MEMBER);
    expect(mockSdk.configure).toHaveBeenCalledTimes(1);
    expect(mockSdk.configure).toHaveBeenCalledWith({
      apiKey: expect.stringMatching(/^(appl|goog)_public_test$/),
      appUserID: MEMBER,
    });
    expect(mockSdk.logIn).not.toHaveBeenCalled();
    expect(storeMember()).toBe(MEMBER);
  });

  test('sign-out lets go of them; the next member logs in by id, not configured again', async () => {
    await storeSignIn(MEMBER);
    await storeSignOut();
    expect(mockSdk.logOut).toHaveBeenCalledTimes(1);
    expect(storeMember()).toBeNull();
    await storeSignIn(OTHER);
    expect(mockSdk.configure).toHaveBeenCalledTimes(1);
    expect(mockSdk.logIn).toHaveBeenCalledWith(OTHER);
    expect(storeMember()).toBe(OTHER);
  });

  test('a sign-out the SDK refuses still forgets the member; with nobody signed in, nothing is called', async () => {
    await storeSignOut();
    expect(mockSdk.logOut).not.toHaveBeenCalled();
    await storeSignIn(MEMBER);
    mockSdk.logOut.mockRejectedValueOnce(new Error('anonymous'));
    await storeSignOut();
    expect(storeMember()).toBeNull();
  });
});

describe('restore purchases', () => {
  test('the store sends its receipts first, then the API is asked; its answer is passed on', async () => {
    await storeSignIn(MEMBER);
    const order: string[] = [];
    mockSdk.restorePurchases.mockImplementationOnce(async () => {
      order.push('store');
      return {};
    });
    const restore = jest.fn(async () => {
      order.push('api');
      return { restore: 'already_requested' as const, billing };
    });
    expect(await restoreStorePurchases({ restore })).toEqual({
      kind: 'already_requested',
      billing,
    });
    expect(order).toEqual(['store', 'api']);
  });

  test('the store fails: the API is not asked', async () => {
    await storeSignIn(MEMBER);
    mockSdk.restorePurchases.mockRejectedValueOnce(new Error('no network'));
    const restore = jest.fn();
    expect(await restoreStorePurchases({ restore })).toEqual({ kind: 'store_failed' });
    expect(restore).not.toHaveBeenCalled();
  });

  test('nobody signed in: nothing is restored in no one’s name', async () => {
    const restore = jest.fn();
    expect(await restoreStorePurchases({ restore })).toEqual({ kind: 'store_failed' });
    expect(mockSdk.restorePurchases).not.toHaveBeenCalled();
  });

  test('an API refusal is thrown, for the screen to word', async () => {
    await storeSignIn(MEMBER);
    const refused = new Error('rate_limited');
    await expect(
      restoreStorePurchases({ restore: jest.fn(async () => Promise.reject(refused)) }),
    ).rejects.toBe(refused);
  });
});

describe('the package that sells a plan (coordinator, 31 Dec 2026)', () => {
  const price = (provider: string, interval = 'month') => ({
    provider,
    amount_usd_cents: 999,
    currency: 'USD',
    interval,
    trial_days: 0,
  });
  const plans = (prices: unknown[] | null) =>
    ({
      plans: [
        { code: 'premium', prices },
        { code: 'gold', prices: [price('app_store')] },
      ],
    }) as never;
  const pack = (identifier: string) => ({ identifier, product: { priceString: '$9.99' } });
  const offering = (...ids: string[]) => ({ current: { availablePackages: ids.map(pack) } });

  test('named <plan>_<interval>, and _trial for the trial product', () => {
    expect(packageIdFor('premium', 'month')).toBe('premium_month');
    expect(packageIdFor('premium', 'month', true)).toBe('premium_month_trial');
    expect(storeProviderFor('ios')).toBe('app_store');
    expect(storeProviderFor('android')).toBe('google_play');
    expect(storeProviderFor('web')).toBeNull();
  });

  test("found in the current offering by the price's interval in this platform's store", async () => {
    await storeSignIn(MEMBER);
    mockSdk.getOfferings.mockResolvedValue(offering('gold_month', 'premium_month'));
    const found = await storePackageFor('premium', plans([price('app_store')]), 'ios');
    expect(found?.identifier).toBe('premium_month');
    const trial = await storePackageFor('premium', plans([price('app_store')]), 'ios', true);
    expect(trial).toBeNull();
  });

  test('not offered: no price in this store, a placeholder price, no package, or nobody signed in', async () => {
    mockSdk.getOfferings.mockResolvedValue(offering('premium_month'));
    expect(await storePackageFor('premium', plans([price('app_store')]), 'ios')).toBeNull();
    await storeSignIn(MEMBER);
    // Only Play sells it, and this is iOS.
    expect(await storePackageFor('premium', plans([price('google_play')]), 'ios')).toBeNull();
    // "Price not set" (every store product id still a placeholder, GAP-MOD10-30).
    expect(await storePackageFor('premium', plans(null), 'ios')).toBeNull();
    // A one-off price is no subscription package, even if a package carries its name.
    mockSdk.getOfferings.mockResolvedValue(offering('premium_month', 'premium_none'));
    expect(await storePackageFor('premium', plans([price('app_store', 'none')]), 'ios')).toBeNull();
    // Priced, but the owner has not named a package for it.
    mockSdk.getOfferings.mockResolvedValue(offering('gold_month'));
    expect(await storePackageFor('premium', plans([price('app_store')]), 'ios')).toBeNull();
    mockSdk.getOfferings.mockResolvedValue({ current: null });
    expect(await storePackageFor('premium', plans([price('app_store')]), 'ios')).toBeNull();
  });
});

describe('the store sheet and what came of it', () => {
  const pack = { identifier: 'premium_month' } as never;
  const refused = (code: string, userCancelled = false) =>
    Object.assign(new Error('refused'), { code, userCancelled });

  test('paid, closed by the member, pending, or declined with why', async () => {
    await storeSignIn(MEMBER);
    mockSdk.purchasePackage.mockResolvedValueOnce({});
    expect(await storeBuy(pack)).toEqual({ kind: 'paid' });
    mockSdk.purchasePackage.mockRejectedValueOnce(refused('1', true));
    expect(await storeBuy(pack)).toEqual({ kind: 'cancelled' });
    mockSdk.purchasePackage.mockRejectedValueOnce(refused('1'));
    expect(await storeBuy(pack)).toEqual({ kind: 'cancelled' });
    mockSdk.purchasePackage.mockRejectedValueOnce(refused('20'));
    expect(await storeBuy(pack)).toEqual({ kind: 'pending' });
    mockSdk.purchasePackage.mockRejectedValueOnce(refused('10'));
    expect(await storeBuy(pack)).toEqual({ kind: 'declined', why: 'network' });
    mockSdk.purchasePackage.mockRejectedValueOnce(refused('7'));
    expect(await storeBuy(pack)).toEqual({ kind: 'declined', why: 'other_account' });
    mockSdk.purchasePackage.mockRejectedValueOnce(refused('3'));
    expect(await storeBuy(pack)).toEqual({ kind: 'declined', why: 'other' });
  });

  test('nobody signed in: no sheet', async () => {
    expect(await storeBuy(pack)).toEqual({ kind: 'declined', why: 'other' });
    expect(mockSdk.purchasePackage).not.toHaveBeenCalled();
  });
});

describe("the store's own trial (reviewer, pull request 1285)", () => {
  const product = (over: object) =>
    ({ identifier: 'premium_trial', introPrice: null, defaultOption: null, ...over }) as never;
  const intro = (price: number, unit: string, units: number, cycles = 1) => ({
    introPrice: {
      price,
      priceString: '',
      cycles,
      period: '',
      periodUnit: unit,
      periodNumberOfUnits: units,
    },
  });
  const free = (unit: string, value: number, billingCycleCount = 1) => ({
    defaultOption: { freePhase: { billingPeriod: { unit, value }, billingCycleCount } },
  });

  test('iOS: a free introductory price, in its own unit; a paid one or none is no trial', () => {
    expect(storeTrialPeriod(product(intro(0, 'DAY', 3)), 'ios')).toEqual({ unit: 'day', count: 3 });
    expect(storeTrialPeriod(product(intro(0, 'WEEK', 1)), 'ios')).toEqual({
      unit: 'week',
      count: 1,
    });
    expect(storeTrialPeriod(product(intro(0.99, 'DAY', 3)), 'ios')).toBeNull();
    expect(storeTrialPeriod(product({}), 'ios')).toBeNull();
    expect(storeTrialPeriod(product(intro(0, 'UNKNOWN', 3)), 'ios')).toBeNull();
    expect(storeTrialPeriod(product(intro(0, 'DAY', 0)), 'ios')).toBeNull();
  });

  test('a month stays a month, never 30 days (P-1364); cycles count in the same unit', () => {
    expect(storeTrialPeriod(product(intro(0, 'MONTH', 1)), 'ios')).toEqual({
      unit: 'month',
      count: 1,
    });
    expect(storeTrialPeriod(product(intro(0, 'YEAR', 1)), 'ios')).toEqual({
      unit: 'year',
      count: 1,
    });
    expect(storeTrialPeriod(product(intro(0, 'WEEK', 1, 3)), 'ios')).toEqual({
      unit: 'week',
      count: 3,
    });
    expect(storeTrialPeriod(product(free('MONTH', 1)), 'android')).toEqual({
      unit: 'month',
      count: 1,
    });
    expect(storeTrialPeriod(product(free('WEEK', 1, 2)), 'android')).toEqual({
      unit: 'week',
      count: 2,
    });
  });

  test("Google Play: the default option's free phase", () => {
    expect(storeTrialPeriod(product(free('DAY', 3)), 'android')).toEqual({ unit: 'day', count: 3 });
    expect(storeTrialPeriod(product({}), 'android')).toBeNull();
  });

  test("iOS asks the store whether this account can have it; Play's offer already says so", async () => {
    await storeSignIn(MEMBER);
    mockSdk.checkTrialOrIntroductoryPriceEligibility.mockResolvedValueOnce({
      premium_trial: { status: 2 },
    });
    expect(await storeTrialEligible(product({}), 'ios')).toBe(true);
    mockSdk.checkTrialOrIntroductoryPriceEligibility.mockResolvedValueOnce({
      premium_trial: { status: 1 },
    });
    expect(await storeTrialEligible(product({}), 'ios')).toBe(false);
    mockSdk.checkTrialOrIntroductoryPriceEligibility.mockResolvedValueOnce({
      premium_trial: { status: 0 },
    });
    expect(await storeTrialEligible(product({}), 'ios')).toBe(false);
    mockSdk.checkTrialOrIntroductoryPriceEligibility.mockRejectedValueOnce(new Error('offline'));
    expect(await storeTrialEligible(product({}), 'ios')).toBe(false);
    expect(await storeTrialEligible(product({}), 'android')).toBe(true);
  });

  test('nobody signed in: not eligible, and the store is not asked', async () => {
    expect(await storeTrialEligible(product({}), 'ios')).toBe(false);
    expect(mockSdk.checkTrialOrIntroductoryPriceEligibility).not.toHaveBeenCalled();
  });
});

test('screens can wait on the signed-in buyer', async () => {
  expect(useStoreMember.getState().id).toBeNull();
  await storeSignIn(MEMBER);
  expect(useStoreMember.getState().id).toBe(MEMBER);
  await storeSignOut();
  expect(useStoreMember.getState().id).toBeNull();
});

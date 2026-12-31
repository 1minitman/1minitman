import { NativeModules } from 'react-native';
import {
  resetStoreForTests,
  restoreStorePurchases,
  storeAvailable,
  storeKeyFor,
  storeMember,
  storeSdk,
  storeSignIn,
  storeSignOut,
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

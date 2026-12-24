import {
  appleToken,
  googleToken,
  providerAvailable,
  providerTokens,
  rawNonce,
} from './provider-tokens';
import { googleIdToken } from './providers';

jest.mock('expo-apple-authentication', () => ({
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
  signInAsync: jest.fn(),
  isAvailableAsync: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('./providers', () => ({
  googleIdToken: jest.fn(),
  googleSignInConfig: jest.fn(() => null),
}));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: jest.fn((_algorithm: string, value: string) =>
    Promise.resolve(`sha256(${value})`),
  ),
  getRandomBytes: jest.fn((count: number) => new Uint8Array(count).fill(171)),
}));

// MOD-03-MOB-04: the providers' sheets as the screens' token source, with a fresh nonce each time.

const credential = (extra: Record<string, unknown> = {}) => ({
  identityToken: 'apple-id-token',
  fullName: { givenName: 'Ada', familyName: 'Okafor' },
  ...extra,
});

describe('the raw nonce', () => {
  it('is 32 random bytes as 64 hex characters', () => {
    expect(rawNonce()).toBe('ab'.repeat(32));
    expect(rawNonce(() => new Uint8Array([1, 255]))).toBe('01ff');
  });
});

describe("Apple's sheet", () => {
  it('asks for the name and e-mail with the hashed nonce, and gives the raw one with the token', async () => {
    const signInAsync = jest.fn().mockResolvedValue(credential());
    await expect(appleToken({ signInAsync }, () => 'raw-nonce')).resolves.toEqual({
      idToken: 'apple-id-token',
      nonce: 'raw-nonce',
      name: { first: 'Ada', last: 'Okafor' },
    });
    expect(signInAsync).toHaveBeenCalledWith({
      requestedScopes: [0, 1],
      nonce: 'sha256(raw-nonce)',
    });
  });

  it('shares the name only when Apple gives it (once, AP2)', async () => {
    const none = jest.fn().mockResolvedValue(credential({ fullName: null }));
    await expect(appleToken({ signInAsync: none }, () => 'n')).resolves.toEqual({
      idToken: 'apple-id-token',
      nonce: 'n',
    });
    const first = jest
      .fn()
      .mockResolvedValue(credential({ fullName: { givenName: 'Ada', familyName: null } }));
    await expect(appleToken({ signInAsync: first }, () => 'n')).resolves.toMatchObject({
      name: { first: 'Ada' },
    });
  });

  it('a closed sheet, or no token, is null; any other failure is thrown', async () => {
    const closed = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('x'), { code: 'ERR_REQUEST_CANCELED' }));
    await expect(appleToken({ signInAsync: closed })).resolves.toBeNull();
    const empty = jest.fn().mockResolvedValue(credential({ identityToken: null }));
    await expect(appleToken({ signInAsync: empty })).resolves.toBeNull();
    const broken = jest.fn().mockRejectedValue(new Error('down'));
    await expect(appleToken({ signInAsync: broken })).rejects.toThrow('down');
  });
});

describe("Google's sheet", () => {
  it('asks with a fresh raw nonce for this platform, and gives it back with the token', async () => {
    const google = jest.fn().mockResolvedValue({ idToken: 'google-id-token' });
    await expect(googleToken(google, () => 'raw-nonce', 'android')).resolves.toEqual({
      idToken: 'google-id-token',
      nonce: 'raw-nonce',
    });
    expect(google).toHaveBeenCalledWith({ nonce: 'raw-nonce', platform: 'android' });
  });

  it('a closed sheet is null; a failure is thrown', async () => {
    await expect(
      googleToken(jest.fn().mockResolvedValue({ cancelled: true }), () => 'n', 'ios'),
    ).resolves.toBeNull();
    await expect(
      googleToken(jest.fn().mockRejectedValue(new Error('no settings')), () => 'n', 'ios'),
    ).rejects.toThrow('no settings');
  });
});

describe('the token source and availability', () => {
  it("asks the provider's own sheet", async () => {
    const apple = jest.requireMock('expo-apple-authentication') as { signInAsync: jest.Mock };
    apple.signInAsync.mockResolvedValue(credential());
    await expect(providerTokens('apple')).resolves.toMatchObject({ idToken: 'apple-id-token' });
    jest.mocked(googleIdToken).mockResolvedValue({ idToken: 'google-id-token' });
    await expect(providerTokens('google')).resolves.toMatchObject({ idToken: 'google-id-token' });
  });

  it('Google where the build has its client ids, on any platform (GAP-MOD03-105)', async () => {
    const yes = jest.fn(() => ({ webClientId: 'web' }));
    const no = jest.fn(() => null);
    const apple = { isAvailableAsync: jest.fn(() => Promise.resolve(false)) };
    await expect(providerAvailable('google', 'android', apple, yes)).resolves.toBe(true);
    await expect(providerAvailable('google', 'ios', apple, yes)).resolves.toBe(true);
    await expect(providerAvailable('google', 'android', apple, no)).resolves.toBe(false);
    expect(yes).toHaveBeenCalledWith('android');
    // By default the build's own settings: none in tests.
    await expect(providerAvailable('google', 'android')).resolves.toBe(false);
  });

  it('Apple on an iPhone that offers it', async () => {
    const yes = { isAvailableAsync: jest.fn(() => Promise.resolve(true)) };
    const no = { isAvailableAsync: jest.fn(() => Promise.resolve(false)) };
    await expect(providerAvailable('apple', 'ios', yes)).resolves.toBe(true);
    await expect(providerAvailable('apple', 'ios', no)).resolves.toBe(false);
    await expect(providerAvailable('apple', 'android', yes)).resolves.toBe(false);
    // By default this phone and its system: Jest runs as iOS, and the mock offers it.
    await expect(providerAvailable('apple')).resolves.toBe(true);
  });
});

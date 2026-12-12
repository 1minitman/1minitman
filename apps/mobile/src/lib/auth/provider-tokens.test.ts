import { appleToken, providerAvailable, providerTokens, rawNonce } from './provider-tokens';

jest.mock('expo-apple-authentication', () => ({
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
  signInAsync: jest.fn(),
  isAvailableAsync: jest.fn(() => Promise.resolve(true)),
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

describe('the token source and availability', () => {
  it('asks Apple; gives no Google token until GAP-MOD03-107', async () => {
    const apple = jest.requireMock('expo-apple-authentication') as { signInAsync: jest.Mock };
    apple.signInAsync.mockResolvedValue(credential());
    await expect(providerTokens('apple')).resolves.toMatchObject({ idToken: 'apple-id-token' });
    await expect(providerTokens('google')).resolves.toBeNull();
  });

  it('Apple on an iPhone that offers it; Google not yet', async () => {
    const yes = { isAvailableAsync: jest.fn(() => Promise.resolve(true)) };
    const no = { isAvailableAsync: jest.fn(() => Promise.resolve(false)) };
    await expect(providerAvailable('apple', 'ios', yes)).resolves.toBe(true);
    await expect(providerAvailable('apple', 'ios', no)).resolves.toBe(false);
    await expect(providerAvailable('apple', 'android', yes)).resolves.toBe(false);
    await expect(providerAvailable('google', 'android', yes)).resolves.toBe(false);
    // By default this phone and its system: Jest runs as iOS, and the mock offers it.
    await expect(providerAvailable('apple')).resolves.toBe(true);
  });
});

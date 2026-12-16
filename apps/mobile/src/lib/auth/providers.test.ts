import {
  androidGoogleIdToken,
  googleIdToken,
  googleIosRedirectScheme,
  googleSignInConfig,
  iosGoogleIdToken,
} from './providers';

jest.mock('../env', () => ({
  env: { googleWebClientId: undefined, googleIosClientId: undefined },
}));
jest.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: jest.fn() }));
jest.mock('expo-auth-session', () => ({
  ResponseType: { Code: 'code' },
  AuthRequest: jest.fn(),
  exchangeCodeAsync: jest.fn(),
}));
jest.mock('react-native-credentials-manager', () => ({ signIn: jest.fn() }));

describe('googleSignInConfig (GAP-MOD03-105)', () => {
  const web = 'web-1.apps.googleusercontent.com';
  const ios = 'ios-1.apps.googleusercontent.com';

  it('needs the web client id on every platform', () => {
    expect(googleSignInConfig('android', { googleIosClientId: ios })).toBeNull();
    expect(googleSignInConfig('ios', { googleIosClientId: ios })).toBeNull();
  });

  it('on Android, uses the web client id alone', () => {
    expect(googleSignInConfig('android', { googleWebClientId: web })).toEqual({ webClientId: web });
  });

  it('on iOS, also needs the iOS client id', () => {
    expect(googleSignInConfig('ios', { googleWebClientId: web })).toBeNull();
    expect(googleSignInConfig('ios', { googleWebClientId: web, googleIosClientId: ios })).toEqual({
      webClientId: web,
      iosClientId: ios,
    });
  });

  it("reads the build's settings by default: none here, so Google stays hidden", () => {
    expect(googleSignInConfig('android')).toBeNull();
  });
});

describe('Google id tokens carry our nonce (GAP-MOD03-27)', () => {
  const ios = {
    webClientId: 'web-1.apps.googleusercontent.com',
    iosClientId: '123-abc.apps.googleusercontent.com',
  };

  const fakeAuth = (
    result: { type: string; params?: Record<string, string> },
    idToken = 'id.token',
  ) => {
    const made: Record<string, unknown>[] = [];
    const exchanges: unknown[] = [];
    class AuthRequest {
      codeVerifier = 'verifier-1';
      constructor(config: Record<string, unknown>) {
        made.push(config);
      }
      promptAsync = jest.fn(async () => result);
    }
    const exchangeCodeAsync = jest.fn(async (config: unknown) => {
      exchanges.push(config);
      return { idToken };
    });
    return { auth: { AuthRequest, exchangeCodeAsync } as never, made, exchanges };
  };

  it('iOS: the nonce goes into the OpenID code request with PKCE, and the id token comes from the exchange', async () => {
    const fake = fakeAuth({ type: 'success', params: { code: 'code-1' } });
    await expect(iosGoogleIdToken(ios, 'nonce-1', fake.auth)).resolves.toEqual({
      idToken: 'id.token',
    });
    expect(fake.made[0]).toEqual({
      clientId: ios.iosClientId,
      redirectUri: 'com.googleusercontent.apps.123-abc:/oauthredirect',
      scopes: ['openid', 'email', 'profile'],
      responseType: 'code',
      usePKCE: true,
      extraParams: { nonce: 'nonce-1' },
    });
    expect(fake.exchanges[0]).toEqual({
      clientId: ios.iosClientId,
      code: 'code-1',
      redirectUri: 'com.googleusercontent.apps.123-abc:/oauthredirect',
      extraParams: { code_verifier: 'verifier-1' },
    });
  });

  it('iOS: a dismissed browser is cancelled; no code or no id token is an error', async () => {
    await expect(iosGoogleIdToken(ios, 'n', fakeAuth({ type: 'dismiss' }).auth)).resolves.toEqual({
      cancelled: true,
    });
    await expect(
      iosGoogleIdToken(ios, 'n', fakeAuth({ type: 'success', params: {} }).auth),
    ).rejects.toThrow('no code');
    await expect(
      iosGoogleIdToken(ios, 'n', fakeAuth({ type: 'success', params: { code: 'c' } }, '').auth),
    ).rejects.toThrow('no id token');
    await expect(
      iosGoogleIdToken({ webClientId: 'w' }, 'n', fakeAuth({ type: 'success' }).auth),
    ).rejects.toThrow('iOS client id');
  });

  it('Android: Credential Manager gets the nonce and the web client as the audience', async () => {
    const signIn = jest.fn(async () => ({ type: 'google-signin', idToken: 'id.android' }));
    await expect(
      androidGoogleIdToken({ webClientId: 'web-1' }, 'nonce-2', signIn as never),
    ).resolves.toEqual({
      idToken: 'id.android',
    });
    expect(signIn).toHaveBeenCalledWith(['google-signin'], {
      googleSignIn: {
        serverClientId: 'web-1',
        nonce: 'nonce-2',
        autoSelectEnabled: false,
        filterByAuthorizedAccounts: false,
      },
    });
  });

  it('Android: a cancellation is cancelled; any other failure is thrown', async () => {
    const cancelled = jest.fn(async () =>
      Promise.reject(new Error('activity is cancelled by the user.')),
    );
    await expect(
      androidGoogleIdToken({ webClientId: 'w' }, 'n', cancelled as never),
    ).resolves.toEqual({
      cancelled: true,
    });
    const failed = jest.fn(async () => Promise.reject(new Error('No credentials available')));
    await expect(androidGoogleIdToken({ webClientId: 'w' }, 'n', failed as never)).rejects.toThrow(
      'No credentials',
    );
  });

  it('googleIdToken picks the platform flow and refuses a build with no Google settings', async () => {
    const flows = {
      ios: jest.fn(async () => ({ idToken: 'i' })),
      android: jest.fn(async () => ({ idToken: 'a' })),
    };
    await expect(googleIdToken({ nonce: 'n', platform: 'android' }, flows)).rejects.toThrow(
      'not set up',
    );
    expect(flows.android).not.toHaveBeenCalled();
    const ids = {
      googleWebClientId: 'web-1',
      googleIosClientId: '123-abc.apps.googleusercontent.com',
    };
    await expect(googleIdToken({ nonce: 'n1', platform: 'android', ids }, flows)).resolves.toEqual({
      idToken: 'a',
    });
    expect(flows.android).toHaveBeenCalledWith({ webClientId: 'web-1' }, 'n1');
    await expect(googleIdToken({ nonce: 'n2', platform: 'ios', ids }, flows)).resolves.toEqual({
      idToken: 'i',
    });
    expect(flows.ios).toHaveBeenCalledWith(
      { webClientId: 'web-1', iosClientId: '123-abc.apps.googleusercontent.com' },
      'n2',
    );
  });

  it('reverses only an iOS client id into its redirect scheme', () => {
    expect(googleIosRedirectScheme('123-abc.apps.googleusercontent.com')).toBe(
      'com.googleusercontent.apps.123-abc',
    );
    expect(googleIosRedirectScheme('nope')).toBeNull();
  });
});

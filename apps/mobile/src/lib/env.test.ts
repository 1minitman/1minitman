import { readEnv } from './env';

describe('readEnv', () => {
  it('reads the API address and leaves crash reporting off when no DSN is set', () => {
    expect(readEnv({ EXPO_PUBLIC_API_URL: 'http://localhost:4000' }, 'local')).toEqual({
      apiUrl: 'http://localhost:4000',
      sentryDsn: undefined,
    });
  });

  it('treats an empty DSN (a copied .env.example) as not set', () => {
    const env = readEnv(
      {
        EXPO_PUBLIC_API_URL: 'http://localhost:4000',
        EXPO_PUBLIC_SENTRY_DSN: ' ',
      },
      'local',
    );
    expect(env.sentryDsn).toBeUndefined();
  });

  it('keeps a DSN that is set', () => {
    const env = readEnv(
      {
        EXPO_PUBLIC_API_URL: 'https://api.example.test',
        EXPO_PUBLIC_SENTRY_DSN: 'https://key@o1.ingest.example.test/1',
      },
      'production',
    );
    expect(env.sentryDsn).toBe('https://key@o1.ingest.example.test/1');
  });

  it('names the setting that is missing', () => {
    expect(() => readEnv({}, 'local')).toThrow('EXPO_PUBLIC_API_URL');
  });

  it('refuses a value that is not an address', () => {
    expect(() =>
      readEnv(
        { EXPO_PUBLIC_API_URL: 'http://localhost:4000', EXPO_PUBLIC_SENTRY_DSN: 'nope' },
        'local',
      ),
    ).toThrow('EXPO_PUBLIC_SENTRY_DSN');
  });

  it.each(['local', 'dev'] as const)('allows plain http on a developer machine (%s)', (appEnv) => {
    expect(readEnv({ EXPO_PUBLIC_API_URL: 'http://192.168.1.20:4000' }, appEnv).apiUrl).toBe(
      'http://192.168.1.20:4000',
    );
  });

  it.each(['demo', 'staging', 'production', 'unknown'] as const)(
    'refuses a %s build whose API address is not https, because every call carries the token',
    (appEnv) => {
      expect(() => readEnv({ EXPO_PUBLIC_API_URL: 'http://api.example.test' }, appEnv)).toThrow(
        'must use https',
      );
      expect(readEnv({ EXPO_PUBLIC_API_URL: 'https://api.example.test' }, appEnv).apiUrl).toBe(
        'https://api.example.test',
      );
    },
  );
});

describe('readEnv: Google sign-in client ids', () => {
  it('keeps them when set and treats blanks as not set', () => {
    const set = readEnv(
      {
        EXPO_PUBLIC_API_URL: 'http://localhost:4000',
        EXPO_PUBLIC_GOOGLE_OAUTH_WEB_CLIENT_ID: ' web-1.apps.googleusercontent.com ',
        EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID: '',
      },
      'local',
    );
    expect(set.googleWebClientId).toBe('web-1.apps.googleusercontent.com');
    expect(set.googleIosClientId).toBeUndefined();
  });
});

describe('readEnv: the store SDK keys (P-1341)', () => {
  it('keeps each platform key when set, treats blanks as not set, and needs neither', () => {
    const set = readEnv(
      {
        EXPO_PUBLIC_API_URL: 'http://localhost:4000',
        EXPO_PUBLIC_REVENUECAT_IOS_KEY: ' appl_public_test ',
        EXPO_PUBLIC_REVENUECAT_ANDROID_KEY: '',
      },
      'local',
    );
    expect(set.revenueCatIosKey).toBe('appl_public_test');
    expect(set.revenueCatAndroidKey).toBeUndefined();
    const none = readEnv({ EXPO_PUBLIC_API_URL: 'http://localhost:4000' }, 'local');
    expect(none.revenueCatIosKey).toBeUndefined();
    expect(none.revenueCatAndroidKey).toBeUndefined();
  });
});

import makeConfig, { googleIosUrlScheme, LOCATION_PURPOSE, resolveAppEnv } from '../../app.config';

describe('resolveAppEnv', () => {
  it.each(['local', 'dev', 'demo', 'staging', 'production'])('accepts %s', (name) => {
    expect(resolveAppEnv({ APP_ENV: name })).toBe(name);
  });

  it('refuses to build when the environment is not set, instead of assuming local', () => {
    expect(() => resolveAppEnv({})).toThrow('APP_ENV is not set');
    expect(() => resolveAppEnv({ APP_ENV: ' ' })).toThrow('APP_ENV is not set');
  });

  it('refuses a name it does not know', () => {
    expect(() => resolveAppEnv({ APP_ENV: 'prod' })).toThrow('is not one of');
  });

  it('refuses local on EAS Build, where the simulator-only app id must never be used', () => {
    expect(() => resolveAppEnv({ APP_ENV: 'local', EAS_BUILD: 'true' })).toThrow('on EAS Build');
    expect(resolveAppEnv({ APP_ENV: 'staging', EAS_BUILD: 'true' })).toBe('staging');
  });
});

describe('googleIosUrlScheme (GAP-MOD03-105)', () => {
  it('reverses the iOS client id into the scheme Google returns to', () => {
    expect(googleIosUrlScheme(' 123-abc.apps.googleusercontent.com ')).toBe(
      'com.googleusercontent.apps.123-abc',
    );
  });

  it('gives no scheme without a client id, or for one that is not an iOS client id', () => {
    expect(googleIosUrlScheme(undefined)).toBeNull();
    expect(googleIosUrlScheme(' ')).toBeNull();
    expect(googleIosUrlScheme('not-a-client-id')).toBeNull();
  });
});

describe('the native plugins (P-0364)', () => {
  const config = makeConfig({ config: {} } as Parameters<typeof makeConfig>[0]);
  const plugin = (name: string) =>
    (config.plugins ?? []).find(
      (entry: unknown) => (Array.isArray(entry) ? entry[0] : entry) === name,
    );

  it('asks for foreground location only, with the provisional reason (GAP-MOD03-103)', () => {
    expect(plugin('expo-location')).toEqual([
      'expo-location',
      {
        locationWhenInUsePermission: LOCATION_PURPOSE,
        isIosBackgroundLocationEnabled: false,
        isAndroidBackgroundLocationEnabled: false,
        isAndroidForegroundServiceEnabled: false,
      },
    ]);
    expect(JSON.stringify(config)).not.toMatch(/Always|BACKGROUND_LOCATION/);
  });

  it('adds notifications and Apple sign-in, and Google only with an iOS client id', () => {
    expect(plugin('expo-notifications')).toBe('expo-notifications');
    expect(plugin('expo-apple-authentication')).toBe('expo-apple-authentication');
    expect(plugin('@react-native-google-signin/google-signin')).toBeUndefined();
  });

  it('adds the Google plugin with its URL scheme once an iOS client id is set', () => {
    const before = process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID;
    process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID = '123-abc.apps.googleusercontent.com';
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const withId = require('../../app.config').default as typeof makeConfig;
        const plugins = withId({ config: {} } as Parameters<typeof makeConfig>[0]).plugins ?? [];
        expect(plugins).toContainEqual([
          '@react-native-google-signin/google-signin',
          { iosUrlScheme: 'com.googleusercontent.apps.123-abc' },
        ]);
      });
    } finally {
      if (before === undefined) delete process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID;
      else process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID = before;
    }
  });
});

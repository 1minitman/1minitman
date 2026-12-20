import makeConfig, {
  googleIosUrlScheme,
  LOCATION_PURPOSE,
  PHOTOS_PURPOSE,
  resolveAppEnv,
} from '../../app.config';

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

  it('opens the photo library only: no camera, no microphone (P-0668)', () => {
    expect(plugin('expo-image-picker')).toEqual([
      'expo-image-picker',
      { photosPermission: PHOTOS_PURPOSE, cameraPermission: false, microphonePermission: false },
    ]);
  });

  it('plays sound in the foreground only: no microphone, no background playback (P-0668)', () => {
    expect(plugin('expo-audio')).toEqual([
      'expo-audio',
      { microphonePermission: false, recordAudioAndroid: false, enableBackgroundPlayback: false },
    ]);
    expect(JSON.stringify(config)).not.toMatch(
      /NSCameraUsageDescription|NSMicrophoneUsageDescription/,
    );
  });

  it('adds notifications and Apple sign-in; no Google plugin, and only the app scheme without an iOS client id', () => {
    expect(plugin('expo-notifications')).toBe('expo-notifications');
    expect(plugin('expo-apple-authentication')).toBe('expo-apple-authentication');
    expect(JSON.stringify(config.plugins)).not.toContain('google-signin');
    expect(config.scheme).toBe('oneminitman');
  });

  it('registers the reversed iOS client id as a scheme once it is set (Google iOS sign-in)', () => {
    const before = process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID;
    process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID = '123-abc.apps.googleusercontent.com';
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const withId = require('../../app.config').default as typeof makeConfig;
        const withScheme = withId({ config: {} } as Parameters<typeof makeConfig>[0]);
        expect(withScheme.scheme).toEqual(['oneminitman', 'com.googleusercontent.apps.123-abc']);
      });
    } finally {
      if (before === undefined) delete process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID;
      else process.env.EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID = before;
    }
  });
});

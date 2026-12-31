import makeConfig, {
  googleIosUrlScheme,
  LOCATION_PURPOSE,
  MICROPHONE_PURPOSE,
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
        // P-1112: `false` takes the plugin's generic "Always" and motion purposes out.
        locationAlwaysAndWhenInUsePermission: false,
        locationAlwaysPermission: false,
        motionUsagePermission: false,
        isIosBackgroundLocationEnabled: false,
        isAndroidBackgroundLocationEnabled: false,
        isAndroidForegroundServiceEnabled: false,
      },
    ]);
    // No "Always" purpose text anywhere, and no background location.
    expect(JSON.stringify(config)).not.toMatch(
      /NSLocationAlways|"[^"]*Always[^"]*":"|BACKGROUND_LOCATION/,
    );
  });

  it('asks the store nothing it does not use (P-1112, TRX-886)', () => {
    // No Face ID purpose: nothing is kept behind biometrics.
    expect(plugin('expo-secure-store')).toEqual(['expo-secure-store', { faceIDPermission: false }]);
    // Only standard, exempt encryption (HTTPS and the operating system's).
    expect(config.ios?.infoPlist).toMatchObject({ ITSAppUsesNonExemptEncryption: false });
    expect(config.android?.blockedPermissions).toEqual([
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      'android.permission.READ_MEDIA_IMAGES',
      // P-1275 (TRX-1049): no scheduled local notification. DETECT_SCREEN_CAPTURE is not here:
      // expo-screen-capture needs it at start-up on Android 14+ (P-1369, TRX-1144).
      'android.permission.RECEIVE_BOOT_COMPLETED',
    ]);
    // P-1341: Google Play's purchase sheet needs BILLING, which the store SDK's manifest adds;
    // nothing here may block it.
    expect(config.android?.blockedPermissions).not.toContain('com.android.vending.BILLING');
    expect(JSON.stringify(config.android ?? {})).not.toMatch(/vending\.BILLING/);
    // The purposes the app does use keep their text (the owner's copy, unchanged here).
    expect(plugin('expo-location')?.[1]).toMatchObject({
      locationWhenInUsePermission: LOCATION_PURPOSE,
    });
    expect(config.ios?.infoPlist).toMatchObject({
      NSMicrophoneUsageDescription: MICROPHONE_PURPOSE,
    });
  });

  it('opens the photo library only, with no camera (P-0668); it does not block the microphone (P-0800)', () => {
    // `microphonePermission: false` here would delete the iOS purpose and block RECORD_AUDIO for
    // the whole app, silently breaking PM8's recording.
    expect(plugin('expo-image-picker')).toEqual([
      'expo-image-picker',
      { photosPermission: PHOTOS_PURPOSE, cameraPermission: false },
    ]);
  });

  it('records voice answers in the foreground only, with its purpose; no background playback (P-0800)', () => {
    expect(plugin('expo-audio')).toEqual([
      'expo-audio',
      {
        microphonePermission: MICROPHONE_PURPOSE,
        recordAudioAndroid: true,
        enableBackgroundPlayback: false,
      },
    ]);
    expect(MICROPHONE_PURPOSE).toMatch(/only while you record/);
    // The iOS key itself, as expo-audio 58.0.12's plugin drops it.
    expect(config.ios?.infoPlist).toMatchObject({
      NSMicrophoneUsageDescription: MICROPHONE_PURPOSE,
    });
    // Still no camera anywhere, and the image picker keeps its microphone off.
    expect(JSON.stringify(config)).not.toMatch(/NSCameraUsageDescription/);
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

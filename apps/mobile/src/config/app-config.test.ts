import type { ConfigContext, ExpoConfig } from 'expo/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// P-0974 (TRX-749; `api-coordinator`, 25 Dec 2026): plain HTTP to the local API is a local
// build's only. The real app.config.ts is loaded once per environment: only `local`'s config
// carries the cleartext plugin's Android manifest change; every hosted environment's has no mods.

type ConfigModule = {
  default: (context: ConfigContext) => ExpoConfig;
  withLocalCleartext: unknown;
};

const load = (
  appEnv: string,
  extra: Record<string, string> = {},
): { config: ExpoConfig; module: ConfigModule } => {
  let loaded: ConfigModule | undefined;
  const before = { ...process.env };
  try {
    Object.assign(process.env, {
      APP_ENV: appEnv,
      // Hosted builds need their own identifiers: made-up ones for the test.
      APP_IOS_BUNDLE_ID: 'com.example.test',
      APP_ANDROID_PACKAGE: 'com.example.test',
    });
    delete process.env.EAS_BUILD;
    Object.assign(process.env, extra);
    jest.isolateModules(() => {
      loaded = jest.requireActual<ConfigModule>('../../app.config');
    });
    // The store ids are read when the config is made, so the environment stays set until then.
    const config = loaded!.default({ config: {} } as ConfigContext);
    return { config, module: loaded! };
  } finally {
    process.env = before;
  }
};

type ManifestMod = (input: unknown) => Promise<{ modResults: TemplateManifest }>;
type TemplateManifest = {
  manifest: {
    $: Record<string, string>;
    application: { $: Record<string, string>; activity?: { $: Record<string, string> }[] }[];
  };
};

// The shape of Expo's Android template: an application with MainActivity, `singleTask`.
const templateManifest = (): TemplateManifest => ({
  manifest: {
    $: { 'xmlns:android': 'x' },
    application: [
      {
        $: { 'android:name': '.MainApplication' },
        activity: [{ $: { 'android:name': '.MainActivity', 'android:launchMode': 'singleTask' } }],
      },
    ],
  },
});

/** Runs a config's Android manifest mods (all of them, in order) on `manifest`. */
const runManifestMods = async (config: ExpoConfig, manifest: TemplateManifest) => {
  const mod = (config as ExpoConfig & { mods?: { android?: { manifest?: ManifestMod } } }).mods
    ?.android?.manifest;
  if (!mod) return manifest;
  const result = await mod({
    ...config,
    modResults: manifest,
    modRequest: { platform: 'android', modName: 'manifest', introspect: true },
  });
  return result.modResults;
};

describe('app.config: plain HTTP for a local build only (P-0974)', () => {
  const cleartext = (manifest: TemplateManifest) =>
    manifest.manifest.application[0]!.$['android:usesCleartextTraffic'];

  test('a local build gets the cleartext manifest change', async () => {
    expect(cleartext(await runManifestMods(load('local').config, templateManifest()))).toBe('true');
  });

  // Since P-1358 every environment has one Android manifest change (MainActivity's launch mode),
  // so this runs them all and checks that cleartext is not among a hosted build's.
  test.each(['dev', 'demo', 'staging', 'production'])('%s gets none of it', async (appEnv) => {
    const { config } = load(appEnv);
    expect(cleartext(await runManifestMods(config, templateManifest()))).toBeUndefined();
    expect(Object.keys((config as { mods?: { android?: object } }).mods?.android ?? {})).toEqual([
      'manifest',
    ]);
    expect(Object.keys((config as { mods?: object }).mods ?? {})).toEqual(['android']);
  });

  test('the plugin sets usesCleartextTraffic on the application, and nothing else', async () => {
    const { module } = load('local');
    const plugin = module.withLocalCleartext as (config: ExpoConfig) => ExpoConfig;
    const configured = plugin({ name: 't', slug: 't' }) as ExpoConfig & {
      mods: { android: { manifest: (input: unknown) => Promise<{ modResults: unknown }> } };
    };
    const manifest = {
      manifest: { $: { 'xmlns:android': 'x' }, application: [{ $: { 'android:name': '.App' } }] },
    };
    const result = await configured.mods.android.manifest({
      ...configured,
      modResults: manifest,
      modRequest: { platform: 'android', modName: 'manifest', introspect: true },
    });
    expect(result.modResults).toEqual({
      manifest: {
        $: { 'xmlns:android': 'x' },
        application: [{ $: { 'android:name': '.App', 'android:usesCleartextTraffic': 'true' } }],
      },
    });
  });

  // The cleartext change keys on APP_ENV, so what keeps it off a hosted build is that an EAS
  // build may not be "local" at all (reviewer, #973).
  test('an EAS build set to local is refused before any config is made', () => {
    expect(() => load('local', { EAS_BUILD: 'true' })).toThrow('APP_ENV is "local" on EAS Build');
  });

  test('an EAS production build loads, with no cleartext change', async () => {
    const { config } = load('production', { EAS_BUILD: 'true' });
    expect(cleartext(await runManifestMods(config, templateManifest()))).toBeUndefined();
  });
});

// P-1358 (TRX-1133): MainActivity is `singleTop` in every environment, so a purchase survives the
// member coming back from their bank's app. `android-launch-mode.test.ts` runs Expo's whole chain
// (its scheme plugin included); these check the change itself.
describe('app.config: Android MainActivity singleTop (P-1358)', () => {
  test.each(['local', 'dev', 'demo', 'staging', 'production'])(
    '%s: MainActivity becomes singleTop',
    async (appEnv) => {
      const manifest = await runManifestMods(load(appEnv).config, templateManifest());
      expect(manifest.manifest.application[0]!.activity).toEqual([
        { $: { 'android:name': '.MainActivity', 'android:launchMode': 'singleTop' } },
      ]);
    },
  );

  const plugin = () =>
    load('production').module as unknown as {
      withSingleTopMainActivity: (config: ExpoConfig) => ExpoConfig;
    };

  test('another activity keeps its own launch mode', async () => {
    const manifest = templateManifest();
    manifest.manifest.application[0]!.activity!.push({
      $: { 'android:name': '.OtherActivity', 'android:launchMode': 'singleTask' },
    });
    const configured = plugin().withSingleTopMainActivity({ name: 't', slug: 't' });
    const result = await runManifestMods(configured, manifest);
    expect(result.manifest.application[0]!.activity).toEqual([
      { $: { 'android:name': '.MainActivity', 'android:launchMode': 'singleTop' } },
      { $: { 'android:name': '.OtherActivity', 'android:launchMode': 'singleTask' } },
    ]);
  });

  test('a manifest without one MainActivity stops the build', async () => {
    const manifest = templateManifest();
    manifest.manifest.application[0]!.activity = [{ $: { 'android:name': '.Elsewhere' } }];
    const configured = plugin().withSingleTopMainActivity({ name: 't', slug: 't' });
    await expect(runManifestMods(configured, manifest)).rejects.toThrow(
      'Expected one .MainActivity in the Android manifest, found 0.',
    );
  });
});

describe('app.config: no Android backups (P-1044)', () => {
  test.each(['local', 'dev', 'staging', 'production'])('%s: allowBackup is off', (env) => {
    expect(load(env).config.android?.allowBackup).toBe(false);
  });
});

describe('app.config: the icon appearances (P-1346, GAP-STD04-05)', () => {
  // A PNG's size and colour type from its header: width, height, then colour type 6 has alpha.
  const png = (relative: string) => {
    const bytes = readFileSync(join(__dirname, '../..', relative));
    expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
    return {
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
      alpha: bytes[25] === 6,
    };
  };

  test.each(['local', 'production'])('%s: iOS has light, dark and tinted icons', (env) => {
    const icon = load(env).config.ios?.icon;
    expect(icon).toEqual({
      light: './assets/images/icon.png',
      dark: './assets/images/icon-dark.png',
      tinted: './assets/images/icon-tinted.png',
    });
    const { light, dark, tinted } = icon as Record<'light' | 'dark' | 'tinted', string>;
    // Light: opaque Ink. Dark: the symbol on a clear ground. Tinted: opaque, white on black (a
    // clear tinted icon is flattened onto white by the build: a blank icon).
    expect(png(light)).toEqual({ width: 1024, height: 1024, alpha: false });
    expect(png(dark)).toEqual({ width: 1024, height: 1024, alpha: true });
    expect(png(tinted)).toEqual({ width: 1024, height: 1024, alpha: false });
  });

  test.each(['local', 'production'])('%s: Android has a themed-icon layer', (env) => {
    const adaptive = load(env).config.android?.adaptiveIcon;
    expect(adaptive?.monochromeImage).toBe('./assets/images/android-icon-foreground.png');
    expect(png(adaptive!.monochromeImage!)).toEqual({ width: 432, height: 432, alpha: true });
  });
});

// P-1275 (TRX-1049): permissions that libraries' manifests add and nothing in the app uses are
// blocked, in every environment (P-1112's four, and RECEIVE_BOOT_COMPLETED: no scheduled local
// notification).
describe('app.config: unused Android permissions blocked (P-1112, P-1275)', () => {
  test.each(['local', 'dev', 'staging', 'production'])('%s: all five blocked', (env) => {
    expect(load(env).config.android?.blockedPermissions).toEqual(
      expect.arrayContaining([
        'android.permission.SYSTEM_ALERT_WINDOW',
        'android.permission.READ_EXTERNAL_STORAGE',
        'android.permission.WRITE_EXTERNAL_STORAGE',
        'android.permission.READ_MEDIA_IMAGES',
        'android.permission.RECEIVE_BOOT_COMPLETED',
      ]),
    );
  });

  // P-1369 (TRX-1144): expo-screen-capture calls registerScreenCaptureCallback when its module is
  // created on Android 14+ (its OnCreate), even though the app only prevents capture, and that
  // call throws without DETECT_SCREEN_CAPTURE: blocking it stopped the app at start-up on an API 34
  // emulator. So it must never be blocked while the app uses expo-screen-capture.
  test.each(['local', 'dev', 'staging', 'production'])(
    '%s: DETECT_SCREEN_CAPTURE stays allowed (expo-screen-capture needs it at start-up)',
    (env) => {
      expect(load(env).config.android?.blockedPermissions).not.toContain(
        'android.permission.DETECT_SCREEN_CAPTURE',
      );
    },
  );
});

// P-1265 (TRX-1039): the app-level privacy manifest. expo-updates keeps its configuration
// override in UserDefaults and ships no manifest of its own; every other native library that uses
// a required-reason API ships one. The collected data types follow the P-1262 draft of the App
// Store privacy labels (17 types, 15 linked, the 2 diagnostics types not, none for tracking).
describe('app.config: the iOS privacy manifest (P-1265)', () => {
  test.each(['local', 'dev', 'staging', 'production'])(
    '%s: UserDefaults CA92.1, no tracking, and the 17 collected types of P-1262',
    (env) => {
      const manifest = load(env).config.ios?.privacyManifests;
      expect(manifest?.NSPrivacyAccessedAPITypes).toEqual([
        {
          NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryUserDefaults',
          NSPrivacyAccessedAPITypeReasons: ['CA92.1'],
        },
      ]);
      expect(manifest?.NSPrivacyTracking).toBe(false);
      expect(manifest?.NSPrivacyTrackingDomains).toEqual([]);
      const types = manifest?.NSPrivacyCollectedDataTypes ?? [];
      expect(types).toHaveLength(17);
      expect(types.filter((t) => t.NSPrivacyCollectedDataTypeLinked)).toHaveLength(15);
      expect(
        types
          .filter((t) => !t.NSPrivacyCollectedDataTypeLinked)
          .map((t) => t.NSPrivacyCollectedDataType)
          .sort(),
      ).toEqual([
        'NSPrivacyCollectedDataTypeCrashData',
        'NSPrivacyCollectedDataTypeOtherDiagnosticData',
      ]);
      expect(types.every((t) => t.NSPrivacyCollectedDataTypeTracking === false)).toBe(true);
      // Every type has a purpose, and only App Functionality and Analytics are used.
      for (const t of types) {
        expect(t.NSPrivacyCollectedDataTypePurposes.length).toBeGreaterThan(0);
        for (const purpose of t.NSPrivacyCollectedDataTypePurposes) {
          expect([
            'NSPrivacyCollectedDataTypePurposeAppFunctionality',
            'NSPrivacyCollectedDataTypePurposeAnalytics',
          ]).toContain(purpose);
        }
      }
      // No type twice.
      expect(new Set(types.map((t) => t.NSPrivacyCollectedDataType)).size).toBe(17);
    },
  );
});

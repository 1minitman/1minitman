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

describe('app.config: plain HTTP for a local build only (P-0974)', () => {
  const manifestMod = (config: ExpoConfig) =>
    (config as ExpoConfig & { mods?: { android?: { manifest?: unknown } } }).mods?.android
      ?.manifest;

  test('a local build gets the cleartext manifest change', () => {
    expect(manifestMod(load('local').config)).toEqual(expect.any(Function));
  });

  test.each(['dev', 'demo', 'staging', 'production'])('%s gets none of it', (appEnv) => {
    const { config } = load(appEnv);
    expect(manifestMod(config)).toBeUndefined();
    expect((config as { mods?: unknown }).mods).toBeUndefined();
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

  test('an EAS production build loads, with no cleartext change', () => {
    const { config } = load('production', { EAS_BUILD: 'true' });
    expect(manifestMod(config)).toBeUndefined();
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

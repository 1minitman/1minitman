import { describe, expect, test } from 'bun:test';
import { ConfigBootstrapSchema } from '@1minitman/contracts';
import type { AppVersionRow, MaintenanceWindowRow } from '../domain/bootstrap';
import type { FlagCaller } from '../domain/flags';
import { createConfigBootstrap, NO_PUBLISHES, type BootstrapSource } from './bootstrap';
import type { PlatformConfig } from './platform-config';

// `GET /v1/config` (MOD-02-API-02; TRX-035, TRX-132) on in-memory ports.
const now = new Date('2026-12-09T12:00:00Z');
const ios: AppVersionRow = {
  minSupported: '1.4.0',
  latest: '1.6.2',
  storeUrl: 'https://apps.example.test/ios',
  downloadMb: 84.5,
  minOsVersion: '16.0',
  releaseNotesKey: 'release.1_6_2',
  runtimeVersion: '1.6.0',
};
const window: MaintenanceWindowRow = {
  kind: 'maintenance',
  platforms: ['ios'],
  startsAt: new Date('2026-12-09T11:00:00Z'),
  endsAt: new Date('2026-12-09T13:00:00Z'),
  cancelledAt: null,
  readOnly: true,
  messageKey: 'maintenance.default',
  statusPageUrl: 'https://status.example.test',
};

type SourceCountry = Awaited<ReturnType<BootstrapSource['countries']>>[number];

const setup = (
  over: {
    flags?: Record<string, boolean>;
    windows?: MaintenanceWindowRow[];
    countries?: SourceCountry[];
  } = {},
) => {
  const seen: { callers: FlagCaller[]; versionQueries: string[] } = {
    callers: [],
    versionQueries: [],
  };
  const config: PlatformConfig = {
    remoteConfig: {
      get: () => Promise.resolve(null as never),
      getOr: (_key, fallback) => Promise.resolve(fallback),
      publicValues: () => Promise.resolve({ 'intro.window_hours': 24 }),
    },
    flags: {
      evaluate: (caller) => {
        seen.callers.push(caller);
        return Promise.resolve(over.flags ?? { 'locale.pcm': true, 'locale.fr': false });
      },
      isOn: () => Promise.resolve(false),
    },
  };
  const source: BootstrapSource = {
    currentAppVersion: (platform, at) => {
      seen.versionQueries.push(`${platform}@${at.toISOString()}`);
      return Promise.resolve(platform === 'ios' ? ios : null);
    },
    maintenanceWindows: () => Promise.resolve(over.windows ?? [window]),
    appLanguages: () =>
      Promise.resolve([
        { code: 'en', nativeName: 'English' },
        { code: 'pcm', nativeName: 'Naijá' },
        { code: 'fr', nativeName: 'Français' },
        { code: 'yo', nativeName: 'Yorùbá' },
      ]),
    countries: () =>
      Promise.resolve(
        over.countries ?? [
          {
            iso2: 'NG',
            nameKey: 'country.ng',
            dialCode: '+234',
            defaultLocale: 'en',
            emergencyNumber: '112',
            emergencyNumberVerified: true,
            allowsInternational: true,
            isLaunchMarket: true,
            defaultMarketStatus: null,
          },
        ],
      ),
    contacts: () => Promise.resolve({ help: 'help@example.test' }),
  };
  const bootstrap = createConfigBootstrap({
    config,
    source,
    catalogueVersions: () => Promise.resolve({ en: 3, pcm: 1, fr: 0 }),
    now: () => now,
  });
  return { bootstrap, seen };
};

describe('createConfigBootstrap', () => {
  test('the full shape for an iOS build below min_supported (TRX-035)', async () => {
    const { bootstrap, seen } = setup();
    const body = await bootstrap({ platform: 'ios', version: '1.3.0' });
    expect(body).toEqual({
      update: {
        state: 'required',
        min_supported: '1.4.0',
        latest: '1.6.2',
        store_url: 'https://apps.example.test/ios',
        download_mb: 84.5,
        min_os_version: '16.0',
        release_notes_key: 'release.1_6_2',
        runtime_version: '1.6.0',
      },
      maintenance: {
        active: true,
        kind: 'maintenance',
        read_only: true,
        message_key: 'maintenance.default',
        until: '2026-12-09T13:00:00.000Z',
        status_page_url: 'https://status.example.test',
      },
      config: { 'intro.window_hours': 24 },
      flags: { 'locale.pcm': true, 'locale.fr': false },
      locales: [
        { code: 'en', native_name: 'English' },
        { code: 'pcm', native_name: 'Naijá' },
      ],
      countries: [
        {
          iso2: 'NG',
          name_key: 'country.ng',
          dial_code: '+234',
          default_locale: 'en',
          emergency_number: '112',
          emergency_number_verified: true,
          allows_international: true,
          is_launch_market: true,
          default_market_status: null,
        },
      ],
      i18n: { en: 3, pcm: 1, fr: 0 },
      contacts: { help: 'help@example.test' },
      oauth: { google_web_client_id: null, apple_services_id: null },
      sign_in: { phone: false },
    });
    expect(seen.versionQueries).toEqual(['ios@2026-12-09T12:00:00.000Z']);
  });

  test('MOD-13 rule 21 (P-0851): each country carries its emergency number, none when null, flagged when not confirmed', async () => {
    const country = (iso2: string, emergencyNumber: string | null, verified: boolean) => ({
      iso2,
      nameKey: `country.${iso2.toLowerCase()}`,
      dialCode: '+1',
      defaultLocale: 'en' as const,
      emergencyNumber,
      emergencyNumberVerified: verified,
      allowsInternational: false,
      isLaunchMarket: false,
      defaultMarketStatus: null,
    });
    const { bootstrap } = setup({
      countries: [
        country('AA', null, false),
        country('BB', '199', false),
        country('CC', '112', true),
        // A verification with no number (the CHECK forbids it) is never shown as confirmed.
        country('DD', null, true),
      ],
    });
    const body = await bootstrap({ platform: 'ios', version: '1.3.0' });
    expect(
      body.countries.map((c) => [c.iso2, c.emergency_number, c.emergency_number_verified]),
    ).toEqual([
      ['AA', null, false],
      ['BB', '199', false],
      ['CC', '112', true],
      ['DD', null, false],
    ]);
    expect(ConfigBootstrapSchema.safeParse(body).success).toBe(true);
  });

  test('P-0916 (TRX-691, GAP-MOD10-109): each country carries its market columns as stored', async () => {
    const base = {
      nameKey: 'country.x',
      dialCode: '+1',
      defaultLocale: 'en' as const,
      emergencyNumber: null,
      emergencyNumberVerified: false,
    };
    const { bootstrap } = setup({
      countries: [
        {
          ...base,
          iso2: 'NG',
          allowsInternational: true,
          isLaunchMarket: true,
          defaultMarketStatus: 'beta',
        },
        {
          ...base,
          iso2: 'GH',
          allowsInternational: true,
          isLaunchMarket: false,
          defaultMarketStatus: 'waitlist',
        },
        {
          ...base,
          iso2: 'KE',
          allowsInternational: false,
          isLaunchMarket: false,
          defaultMarketStatus: null,
        },
      ],
    });
    const body = await bootstrap({ platform: 'ios', version: '1.3.0' });
    expect(
      body.countries.map((c) => [
        c.iso2,
        c.allows_international,
        c.is_launch_market,
        c.default_market_status,
      ]),
    ).toEqual([
      ['NG', true, true, 'beta'],
      ['GH', true, false, 'waitlist'],
      ['KE', false, false, null],
    ]);
    expect(ConfigBootstrapSchema.safeParse(body).success).toBe(true);
  });

  test('flags are evaluated signed out, with platform and app version (TRX-128 (3))', async () => {
    const { bootstrap, seen } = setup();
    await bootstrap({ platform: 'android', version: '2.0.0' });
    expect(seen.callers).toEqual([{ platform: 'android', appVersion: '2.0.0' }]);
  });

  test('the fourth state when the system is too old (GAP-MOD02-13 (a))', async () => {
    const { bootstrap } = setup();
    const body = await bootstrap({ platform: 'ios', version: '1.3.0', osVersion: '15.8' });
    expect(body.update.state).toBe('os_unsupported');
  });

  test('web: no version row is read, state none, maintenance only when the window covers web', async () => {
    const { bootstrap, seen } = setup();
    const body = await bootstrap({ platform: 'web', version: '1.0.0' });
    expect(seen.versionQueries).toEqual([]);
    expect(body.update).toEqual({
      state: 'none',
      min_supported: null,
      latest: null,
      store_url: null,
      download_mb: null,
      min_os_version: null,
      release_notes_key: null,
      runtime_version: null,
    });
    expect(body.maintenance).toBeNull();
  });

  test('an open-ended window has until null; English is offered even with every flag off', async () => {
    const { bootstrap } = setup({ flags: {}, windows: [{ ...window, endsAt: null }] });
    const body = await bootstrap({ platform: 'ios', version: '1.6.2' });
    expect(body.maintenance?.until).toBeNull();
    expect(body.locales).toEqual([{ code: 'en', native_name: 'English' }]);
  });

  test('NO_PUBLISHES and the default clock', async () => {
    expect(await NO_PUBLISHES()).toEqual({ en: 0, pcm: 0, fr: 0 });
    const reader = createConfigBootstrap({
      config: {
        remoteConfig: {
          get: () => Promise.resolve(null as never),
          getOr: (_key, fallback) => Promise.resolve(fallback),
          publicValues: () => Promise.resolve({}),
        },
        flags: { evaluate: () => Promise.resolve({}), isOn: () => Promise.resolve(false) },
      },
      source: {
        currentAppVersion: () => Promise.resolve(null),
        maintenanceWindows: () => Promise.resolve([]),
        appLanguages: () => Promise.resolve([]),
        countries: () => Promise.resolve([]),
        contacts: () => Promise.resolve({}),
      },
      catalogueVersions: NO_PUBLISHES,
    });
    const body = await reader({ platform: 'android', version: '1.0.0' });
    expect(body.update.state).toBe('none');
    expect(body.i18n).toEqual({ en: 0, pcm: 0, fr: 0 });
    expect(body.oauth).toEqual({ google_web_client_id: null, apple_services_id: null });
  });

  test('the public OAuth client ids are given as set; an empty one is null (TRX-171)', async () => {
    const base = {
      config: {
        remoteConfig: {
          get: () => Promise.resolve(null as never),
          getOr: <T>(_key: string, fallback: T) => Promise.resolve(fallback),
          publicValues: () => Promise.resolve({}),
        },
        flags: { evaluate: () => Promise.resolve({}), isOn: () => Promise.resolve(false) },
      },
      source: {
        currentAppVersion: () => Promise.resolve(null),
        maintenanceWindows: () => Promise.resolve([]),
        appLanguages: () => Promise.resolve([]),
        countries: () => Promise.resolve([]),
        contacts: () => Promise.resolve({}),
      },
      catalogueVersions: NO_PUBLISHES,
    };
    const both = createConfigBootstrap({
      ...base,
      oauthClientIds: {
        googleWeb: 'web-client.apps.example.test',
        appleServices: 'test.example.web',
      },
    });
    expect((await both({ platform: 'web', version: '0.1.0' })).oauth).toEqual({
      google_web_client_id: 'web-client.apps.example.test',
      apple_services_id: 'test.example.web',
    });
    const googleOnly = createConfigBootstrap({
      ...base,
      oauthClientIds: { googleWeb: 'web-client.apps.example.test', appleServices: '' },
    });
    expect((await googleOnly({ platform: 'web', version: '0.1.0' })).oauth).toEqual({
      google_web_client_id: 'web-client.apps.example.test',
      apple_services_id: null,
    });

    // sign_in (TRX-194, GAP-MOD03-99): phone only where the phone module offers it, asked on every
    // call; unwired, it is false.
    expect((await both({ platform: 'ios', version: '0.1.0' })).sign_in).toEqual({ phone: false });
    let offered = false;
    const methods = createConfigBootstrap({ ...base, signInMethods: () => ({ phone: offered }) });
    expect((await methods({ platform: 'android', version: '0.1.0' })).sign_in).toEqual({
      phone: false,
    });
    offered = true;
    expect((await methods({ platform: 'android', version: '0.1.0' })).sign_in).toEqual({
      phone: true,
    });
  });
});

import { PublicSiteConfigSchema } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import type { FlagReader, RemoteConfigReader } from '../application/platform-config';
import { createSiteConfig, OFFERS_FLAG } from '../application/site-config';
import type { SiteConfigSource } from '../domain/ports';
import type { LanguageRow, WebMaintenanceWindow } from '../domain/site-config';
import {
  mountSiteConfigRoutes,
  PUBLIC_CONFIG_CACHE_CONTROL,
  unavailableSiteConfig,
  websiteFormGuard,
} from './site-config-routes';

// The service over a fake source and flag reader, and the route and form guard over it.

const LANGUAGES: LanguageRow[] = [
  { code: 'en', nativeName: 'English', isAppLocale: true, isActive: true, popularity: 100 },
  { code: 'pcm', nativeName: 'Naijá', isAppLocale: true, isActive: true, popularity: 95 },
  { code: 'fr', nativeName: 'Français', isAppLocale: true, isActive: true, popularity: 80 },
  { code: 'yo', nativeName: 'Yorùbá', isAppLocale: false, isActive: true, popularity: 90 },
];

const SEED: Record<string, unknown> = {
  banner: { enabled: false },
  maintenance: {
    enabled: false,
    message: null,
    until: null,
    status_url: null,
    exempt_forms: ['safety_report'],
  },
  app: {
    ios: { status: 'live', app_store_id: null, url: null, provider_token: null },
    android: { status: 'live', package_name: null, url: null },
    countries_available: ['NG'],
    min_os: { ios: '15', android: '9' },
    cta_label: { en: 'Get the app' },
    badge_assets: {},
    qr_target: null,
  },
  locales: ['en', 'pcm', 'fr'],
  contacts: { help: 'help@1minitman.com', press: 'press@1minitman.com' },
};

const fake = (
  settings: Record<string, unknown> = SEED,
  windows: WebMaintenanceWindow[] = [],
  offersOn = false,
  remote: Record<string, unknown> = { 'site.help_cache_limit': 50 },
) => {
  const asked: { keys: string[][]; flags: string[]; remote: string[] } = {
    keys: [],
    flags: [],
    remote: [],
  };
  const source: SiteConfigSource = {
    async loadSiteSettings(keys) {
      asked.keys.push([...keys]);
      return new Map(keys.filter((key) => key in settings).map((key) => [key, settings[key]]));
    },
    async loadActiveWebMaintenance() {
      return windows;
    },
    async loadLanguages() {
      return LANGUAGES;
    },
  };
  const flags: FlagReader = {
    async evaluate() {
      return { [OFFERS_FLAG]: offersOn };
    },
    async isOn(key, caller) {
      asked.flags.push(`${key}:${caller.platform}`);
      return key === OFFERS_FLAG && offersOn;
    },
  };
  // The remote config as the reader gives it: the stored value, or null when the key is not set.
  const remoteConfig = {
    get: (async (key: string) => {
      asked.remote.push(key);
      return remote[key] ?? null;
    }) as Pick<RemoteConfigReader, 'get'>['get'],
  };
  return { siteConfig: createSiteConfig({ source, flags, remoteConfig }), asked };
};

const NOW = new Date('2026-12-09T12:00:00Z');
const later = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

describe('the service', () => {
  test('the seeded settings: no banner, no maintenance, three languages on, the contacts', async () => {
    const { siteConfig, asked } = fake();
    expect(await siteConfig.read(NOW)).toEqual({
      banner: null,
      maintenance: {
        enabled: false,
        message: null,
        until: null,
        status_url: null,
        exempt_forms: ['safety_report'],
      },
      app: {
        ios: { status: 'live', url: null, app_store_id: null, provider_token: null },
        android: { status: 'live', url: null, package_name: null },
        countries_available: ['NG'],
        min_os: { ios: '15', android: '9' },
        cta_label: { en: 'Get the app' },
        badge_assets: {},
        qr_target: null,
      },
      locales: [
        { code: 'en', native_name: 'English', enabled: true },
        { code: 'pcm', native_name: 'Naijá', enabled: true },
        { code: 'fr', native_name: 'Français', enabled: true },
      ],
      contacts: { help: 'help@1minitman.com', press: 'press@1minitman.com' },
      help_cache_limit: 50,
    });
    // One read of the five keys; the offer flag is asked for the website; the help cache size
    // comes from remote config (TRX-170).
    expect(asked.keys).toEqual([['banner', 'maintenance', 'app', 'locales', 'contacts']]);
    expect(asked.flags).toEqual([`${OFFERS_FLAG}:web`]);
    expect(asked.remote).toEqual(['site.help_cache_limit']);
  });

  test('TRX-170: the help cache size is the stored value; not set, or not a whole number of at least 1, is null', async () => {
    const limit = async (value: unknown) =>
      (await fake(SEED, [], false, { 'site.help_cache_limit': value }).siteConfig.read(NOW))
        .help_cache_limit;
    expect(await limit(120)).toBe(120);
    expect(await limit(1)).toBe(1);
    expect(await limit(null)).toBeNull();
    for (const bad of [0, -5, 2.5, '50', true]) expect(await limit(bad)).toBeNull();
    expect((await fake(SEED, [], false, {}).siteConfig.read(NOW)).help_cache_limit).toBeNull();
  });

  test('a form check does not read the help cache size', async () => {
    const { siteConfig, asked } = fake();
    await siteConfig.formGate('contact', NOW);
    expect(asked.remote).toEqual([]);
  });

  test('an offer banner shows only while the flag is on; maintenance hides it', async () => {
    const offer = {
      ...SEED,
      banner: { enabled: true, id: 'o1', kind: 'offer', message: { en: 'Half price' } },
    };
    expect((await fake(offer).siteConfig.read(NOW)).banner).toBeNull();
    expect((await fake(offer, [], true).siteConfig.read(NOW)).banner?.id).toBe('o1');
    const window = { endsAt: new Date(later(3_600_000)), statusPageUrl: null };
    const during = await fake(offer, [window], true).siteConfig.read(NOW);
    expect(during.banner).toBeNull();
    expect(during.maintenance).toMatchObject({ enabled: true, until: later(3_600_000) });
  });

  test('an incident still shows during maintenance', async () => {
    const incident = {
      ...SEED,
      banner: { enabled: true, id: 'i1', kind: 'incident', message: { en: 'SMS codes are slow' } },
      maintenance: { ...(SEED.maintenance as object), enabled: true, message: { en: 'Back soon' } },
    };
    const config = await fake(incident).siteConfig.read(NOW);
    expect(config.banner).toMatchObject({ id: 'i1', kind: 'incident', dismissible: false });
    expect(config.maintenance).toMatchObject({ enabled: true, message: { en: 'Back soon' } });
  });

  test('missing settings rows read as empty, not as an error', async () => {
    const config = await fake({}).siteConfig.read(NOW);
    expect(config.banner).toBeNull();
    expect(config.maintenance.enabled).toBe(false);
    expect(config.contacts).toEqual({});
    expect(config.locales.every((locale) => !locale.enabled)).toBe(true);
  });

  test('the form gate reads only the maintenance setting and the windows', async () => {
    const { siteConfig, asked } = fake();
    expect(await siteConfig.formGate('contact', NOW)).toEqual({ open: true });
    expect(asked.keys).toEqual([['maintenance']]);
    expect(asked.flags).toEqual([]);

    const on = {
      ...SEED,
      maintenance: { ...(SEED.maintenance as object), enabled: true, until: later(120_000) },
    };
    expect(await fake(on).siteConfig.formGate('contact', NOW)).toEqual({
      open: false,
      retryAfterSeconds: 120,
    });
    expect(await fake(on).siteConfig.formGate('safety_report', NOW)).toEqual({ open: true });
  });
});

const app = (siteConfig: ReturnType<typeof fake>['siteConfig']): Router => {
  const router = createRouter();
  router.use('*', requestContext(createLogger('error')));
  router.onError(errorHandler);
  mountSiteConfigRoutes(router, { siteConfig });
  router.use('/forms/contact', websiteFormGuard(siteConfig, 'contact'));
  router.use('/forms/safety', websiteFormGuard(siteConfig, 'safety_report'));
  router.post('/forms/contact', (c) => c.json({ sent: true }, 202));
  router.post('/forms/safety', (c) => c.json({ sent: true }, 202));
  return router;
};

describe('GET /config', () => {
  test('200 with the contract shape, cached at the edge for 60 s', async () => {
    const res = await app(fake().siteConfig).request('/config');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(PUBLIC_CONFIG_CACHE_CONTROL);
    const parsed = PublicSiteConfigSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    const body = parsed.data!;
    expect(body.locales.map((locale) => locale.code)).toEqual(['en', 'pcm', 'fr']);
    expect(body.help_cache_limit).toBe(50);
  });

  test('TRX-170: an unset help cache size is null in the body, which the contract allows', async () => {
    const res = await app(fake(SEED, [], false, {}).siteConfig).request('/config');
    const parsed = PublicSiteConfigSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    expect(parsed.data!.help_cache_limit).toBeNull();
  });

  test('TRX-170: the contract refuses a help cache size below 1 or not whole', () => {
    const body = (help_cache_limit: unknown) => ({
      banner: null,
      maintenance: {
        enabled: false,
        message: null,
        until: null,
        status_url: null,
        exempt_forms: [],
      },
      app: {
        ios: { status: 'live', url: null, app_store_id: null, provider_token: null },
        android: { status: 'live', url: null, package_name: null },
        countries_available: [],
        min_os: { ios: null, android: null },
        cta_label: null,
        badge_assets: {},
        qr_target: null,
      },
      locales: [],
      contacts: {},
      help_cache_limit,
    });
    expect(PublicSiteConfigSchema.safeParse(body(50)).success).toBe(true);
    expect(PublicSiteConfigSchema.safeParse(body(null)).success).toBe(true);
    for (const bad of [0, -1, 2.5, '50', undefined]) {
      expect(PublicSiteConfigSchema.safeParse(body(bad)).success).toBe(false);
    }
  });

  test('a banner and maintenance in the body also match the contract', async () => {
    const settings = {
      ...SEED,
      banner: {
        enabled: true,
        id: 'm1',
        kind: 'maintenance',
        message: { en: 'Forms pause tonight' },
        link_label: { en: 'Status' },
        link_target: 'https://status.example',
        starts_at: '2026-01-01T00:00:00Z',
        ends_at: '2099-01-01T00:00:00Z',
      },
    };
    const window = { endsAt: new Date('2099-01-01T00:00:00Z'), statusPageUrl: 'https://s.example' };
    const res = await app(fake(settings, [window]).siteConfig).request('/config');
    const parsed = PublicSiteConfigSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    const body = parsed.data!;
    expect(body.banner?.kind).toBe('maintenance');
    expect(body.maintenance).toMatchObject({ enabled: true, status_url: 'https://s.example' });
  });
});

describe('the website form guard (rule 13, OD-32)', () => {
  const paused = (until: string | null) => ({
    ...SEED,
    maintenance: { ...(SEED.maintenance as object), enabled: true, until },
  });

  test('outside maintenance a form goes through', async () => {
    const res = await app(fake().siteConfig).request('/forms/contact', { method: 'POST' });
    expect(res.status).toBe(202);
  });

  test('during maintenance a form answers 503 maintenance with Retry-After', async () => {
    const until = new Date(Date.now() + 10 * 60_000).toISOString();
    const res = await app(fake(paused(until)).siteConfig).request('/forms/contact', {
      method: 'POST',
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const retry = Number(res.headers.get('retry-after'));
    expect(retry).toBeGreaterThan(590);
    expect(retry).toBeLessThanOrEqual(600);
    const body = await res.json();
    expect(body).toMatchObject({ reason: 'maintenance', retry_after_seconds: retry });
  });

  test('with no end time the form asks to retry after 60 s', async () => {
    const res = await app(fake(paused(null)).siteConfig).request('/forms/contact', {
      method: 'POST',
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('60');
  });

  test('a maintenance window for web pauses forms as well', async () => {
    const window = { endsAt: null, statusPageUrl: null };
    const res = await app(fake(SEED, [window]).siteConfig).request('/forms/contact', {
      method: 'POST',
    });
    expect(res.status).toBe(503);
  });

  test('the safety report stays open during maintenance', async () => {
    const res = await app(fake(paused(null)).siteConfig).request('/forms/safety', {
      method: 'POST',
    });
    expect(res.status).toBe(202);
  });
});

describe('without a config source', () => {
  test('the route is declared and answers 503 dependency_unavailable; forms are not let through', async () => {
    const res = await app(unavailableSiteConfig).request('/config');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ reason: 'dependency_unavailable' });
    const form = await app(unavailableSiteConfig).request('/forms/contact', { method: 'POST' });
    expect(form.status).toBe(503);
  });
});

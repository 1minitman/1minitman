import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  formOpen,
  helpCacheLimit,
  liveBanner,
  localisedText,
  pickBanner,
  retryAfterSeconds,
  siteApp,
  siteContacts,
  siteLocales,
  siteMaintenance,
  type LanguageRow,
  type SiteBanner,
} from './site-config';

const NOW = new Date('2026-12-09T12:00:00Z');
const HOUR = 3_600_000;
const at = (offset: number) => new Date(NOW.getTime() + offset).toISOString();

const stored = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  id: 'b1',
  kind: 'info',
  message: { en: 'New in Lagos', fr: 'Nouveau à Lagos' },
  link_label: { en: 'Read more' },
  link_target: '/journal',
  starts_at: null,
  ends_at: null,
  dismissible: true,
  ...over,
});

describe('localisedText', () => {
  test('keeps text entries and needs English', () => {
    expect(localisedText({ en: 'Hi', fr: 'Salut', pcm: 3, yo: ' ' })).toEqual({
      en: 'Hi',
      fr: 'Salut',
    });
    expect(localisedText({ fr: 'Salut' })).toBeNull();
    expect(localisedText('Hi')).toBeNull();
    expect(localisedText(null)).toBeNull();
    expect(localisedText(['Hi'])).toBeNull();
  });
});

describe('liveBanner (rule 14, W06)', () => {
  test('an enabled banner inside its window is shown with the visitor-facing fields', () => {
    expect(liveBanner(stored({ starts_at: at(-HOUR), ends_at: at(HOUR) }), NOW, false)).toEqual({
      id: 'b1',
      kind: 'info',
      message: { en: 'New in Lagos', fr: 'Nouveau à Lagos' },
      link_label: { en: 'Read more' },
      link_target: '/journal',
      dismissible: true,
      starts_at: at(-HOUR),
      ends_at: at(HOUR),
    });
  });

  test('off, not started, ended, or not the agreed shape: no banner', () => {
    expect(liveBanner({ enabled: false }, NOW, true)).toBeNull();
    expect(liveBanner(stored({ enabled: 'yes' }), NOW, true)).toBeNull();
    expect(liveBanner(stored({ starts_at: at(HOUR) }), NOW, true)).toBeNull();
    expect(liveBanner(stored({ ends_at: at(-HOUR) }), NOW, true)).toBeNull();
    expect(liveBanner(stored({ ends_at: NOW.toISOString() }), NOW, true)).toBeNull();
    expect(liveBanner(stored({ id: '' }), NOW, true)).toBeNull();
    expect(liveBanner(stored({ kind: 'promo' }), NOW, true)).toBeNull();
    expect(liveBanner(stored({ message: { fr: 'Salut' } }), NOW, true)).toBeNull();
    expect(liveBanner(null, NOW, true)).toBeNull();
    expect(liveBanner([stored()], NOW, true)).toBeNull();
  });

  test('an offer only while offers.enabled is on (OD-01)', () => {
    expect(liveBanner(stored({ kind: 'offer' }), NOW, false)).toBeNull();
    expect(liveBanner(stored({ kind: 'offer' }), NOW, true)?.kind).toBe('offer');
  });

  test('an incident is never dismissible; others default to dismissible', () => {
    expect(
      liveBanner(stored({ kind: 'incident', dismissible: true }), NOW, false)?.dismissible,
    ).toBe(false);
    const { dismissible: _dropped, ...noFlag } = stored();
    expect(liveBanner(noFlag, NOW, false)?.dismissible).toBe(true);
    expect(liveBanner(stored({ dismissible: false }), NOW, false)?.dismissible).toBe(false);
  });

  test('a time that is not a time is ignored; missing link fields are null', () => {
    const banner = liveBanner(
      stored({ starts_at: 'soon', ends_at: 42, link_label: 'x', link_target: '' }),
      NOW,
      false,
    );
    expect(banner).toMatchObject({
      starts_at: null,
      ends_at: null,
      link_label: null,
      link_target: null,
    });
  });
});

describe('pickBanner: at most one, incident > maintenance > offer > info', () => {
  const of = (kind: SiteBanner['kind']) => liveBanner(stored({ kind }), NOW, true)!;

  test('without maintenance the live banner is returned', () => {
    for (const kind of ['incident', 'maintenance', 'offer', 'info'] as const) {
      expect(pickBanner(of(kind), false)?.kind).toBe(kind);
    }
    expect(pickBanner(null, false)).toBeNull();
    expect(pickBanner(null, true)).toBeNull();
  });

  test('during maintenance only an incident or a maintenance banner is returned', () => {
    expect(pickBanner(of('incident'), true)?.kind).toBe('incident');
    expect(pickBanner(of('maintenance'), true)?.kind).toBe('maintenance');
    expect(pickBanner(of('offer'), true)).toBeNull();
    expect(pickBanner(of('info'), true)).toBeNull();
  });
});

describe('siteMaintenance (DEC-012 (a))', () => {
  const setting = (over: Record<string, unknown> = {}) => ({
    enabled: false,
    message: null,
    until: null,
    status_url: null,
    exempt_forms: ['safety_report'],
    ...over,
  });

  test('off: nothing but the exempt list', () => {
    expect(siteMaintenance(setting(), [])).toEqual({
      enabled: false,
      message: null,
      until: null,
      status_url: null,
      exempt_forms: ['safety_report'],
    });
  });

  test('the website switch on: its own fields', () => {
    expect(
      siteMaintenance(
        setting({
          enabled: true,
          message: { en: 'Back soon' },
          until: at(2 * HOUR),
          status_url: 'https://status.example',
        }),
        [],
      ),
    ).toEqual({
      enabled: true,
      message: { en: 'Back soon' },
      until: at(2 * HOUR),
      status_url: 'https://status.example',
      exempt_forms: ['safety_report'],
    });
  });

  test('a web window alone turns it on, with its end and status page', () => {
    expect(
      siteMaintenance(setting(), [
        { endsAt: new Date(at(HOUR)), statusPageUrl: null },
        { endsAt: new Date(at(3 * HOUR)), statusPageUrl: 'https://status.example/w' },
      ]),
    ).toEqual({
      enabled: true,
      message: null,
      until: at(3 * HOUR),
      status_url: 'https://status.example/w',
      exempt_forms: ['safety_report'],
    });
  });

  test('an open-ended window leaves `until` empty', () => {
    const state = siteMaintenance(setting(), [
      { endsAt: new Date(at(HOUR)), statusPageUrl: null },
      { endsAt: null, statusPageUrl: null },
    ]);
    expect(state.until).toBeNull();
  });

  test('both on: the website fields win, a window fills the gaps', () => {
    const state = siteMaintenance(setting({ enabled: true, until: null, status_url: null }), [
      { endsAt: new Date(at(HOUR)), statusPageUrl: 'https://status.example/w' },
    ]);
    expect(state).toMatchObject({ until: at(HOUR), status_url: 'https://status.example/w' });
    const own = siteMaintenance(
      setting({ enabled: true, until: at(2 * HOUR), status_url: 'https://status.example' }),
      [{ endsAt: new Date(at(HOUR)), statusPageUrl: 'https://status.example/w' }],
    );
    expect(own).toMatchObject({ until: at(2 * HOUR), status_url: 'https://status.example' });
  });

  test('a setting that is not the agreed shape reads as off with no exemptions', () => {
    expect(siteMaintenance('on', [])).toMatchObject({ enabled: false, exempt_forms: [] });
    expect(
      siteMaintenance(setting({ exempt_forms: ['safety_report', 7] }), []).exempt_forms,
    ).toEqual(['safety_report']);
  });
});

describe('the form gate (rule 13, OD-32)', () => {
  const on = siteMaintenance({ enabled: true, exempt_forms: ['safety_report'] }, []);
  const off = siteMaintenance({ enabled: false, exempt_forms: ['safety_report'] }, []);

  test('forms are open outside maintenance; during it only the exempt ones', () => {
    expect(formOpen(off, 'contact')).toBe(true);
    expect(formOpen(on, 'contact')).toBe(false);
    expect(formOpen(on, 'safety_report')).toBe(true);
  });

  test('Retry-After is the time left, rounded up, or the 60 s default', () => {
    expect(retryAfterSeconds(at(90_500), NOW)).toBe(91);
    expect(retryAfterSeconds(at(-HOUR), NOW)).toBe(DEFAULT_RETRY_AFTER_SECONDS);
    expect(retryAfterSeconds(NOW.toISOString(), NOW)).toBe(DEFAULT_RETRY_AFTER_SECONDS);
    expect(retryAfterSeconds(null, NOW)).toBe(DEFAULT_RETRY_AFTER_SECONDS);
    expect(retryAfterSeconds('later', NOW)).toBe(DEFAULT_RETRY_AFTER_SECONDS);
  });
});

describe('siteLocales (TRX-024, DEC-011 (a))', () => {
  const language = (code: string, over: Partial<LanguageRow> = {}): LanguageRow => ({
    code,
    nativeName: code.toUpperCase(),
    isAppLocale: false,
    isActive: true,
    popularity: 0,
    ...over,
  });
  const rows = [
    language('yo', { nativeName: 'Yorùbá', popularity: 90 }),
    language('fr', { nativeName: 'Français', isAppLocale: true, popularity: 80 }),
    language('en', { nativeName: 'English', isAppLocale: true, popularity: 100 }),
    language('pcm', { nativeName: 'Naijá', isAppLocale: true, popularity: 95 }),
    language('ha', { isActive: false, popularity: 85 }),
  ];

  test('the seeded list: the three app locales, all on, in the setting’s order', () => {
    expect(siteLocales(['en', 'pcm', 'fr'], rows)).toEqual([
      { code: 'en', native_name: 'English', enabled: true },
      { code: 'pcm', native_name: 'Naijá', enabled: true },
      { code: 'fr', native_name: 'Français', enabled: true },
    ]);
  });

  test('an app locale the setting leaves out is listed as off, after the listed ones', () => {
    expect(siteLocales(['en', 'fr'], rows)).toEqual([
      { code: 'en', native_name: 'English', enabled: true },
      { code: 'fr', native_name: 'Français', enabled: true },
      { code: 'pcm', native_name: 'Naijá', enabled: false },
    ]);
  });

  test('a listed language that is not an app locale is offered; an inactive one never', () => {
    expect(siteLocales(['en', 'yo', 'ha'], rows).map((l) => [l.code, l.enabled])).toEqual([
      ['en', true],
      ['yo', true],
      ['pcm', false],
      ['fr', false],
    ]);
  });

  test('a setting that is not a list offers the app locales, off, by popularity', () => {
    expect(siteLocales({ en: true }, rows).map((l) => [l.code, l.enabled])).toEqual([
      ['en', false],
      ['pcm', false],
      ['fr', false],
    ]);
    expect(siteLocales(['en', 3], rows)[0]).toEqual({
      code: 'en',
      native_name: 'English',
      enabled: true,
    });
  });
});

describe('siteApp and siteContacts', () => {
  test('the seeded app setting, known fields only', () => {
    expect(
      siteApp({
        ios: { status: 'live', app_store_id: null, url: null, provider_token: null },
        android: { status: 'live', package_name: null, url: null },
        countries_available: ['NG'],
        min_os: { ios: '15', android: '9' },
        cta_label: { en: 'Get the app' },
        badge_assets: {},
        qr_target: null,
        secret_note: 'not for the website',
      }),
    ).toEqual({
      ios: { status: 'live', url: null, app_store_id: null, provider_token: null },
      android: { status: 'live', url: null, package_name: null },
      countries_available: ['NG'],
      min_os: { ios: '15', android: '9' },
      cta_label: { en: 'Get the app' },
      badge_assets: {},
      qr_target: null,
    });
  });

  test('a missing or unknown store status reads as unavailable', () => {
    const app = siteApp({ ios: { status: 'beta' }, countries_available: 'NG' });
    expect(app.ios.status).toBe('unavailable');
    expect(app.android.status).toBe('unavailable');
    expect(app.countries_available).toEqual([]);
    expect(siteApp(null).min_os).toEqual({ ios: null, android: null });
  });

  test('contacts keep text addresses only', () => {
    expect(siteContacts({ help: 'help@1minitman.com', press: 3 })).toEqual({
      help: 'help@1minitman.com',
    });
    expect(siteContacts('help@1minitman.com')).toEqual({});
  });
});

describe('helpCacheLimit (TRX-170)', () => {
  test('a whole number of at least 1 passes; anything else is null', () => {
    expect(helpCacheLimit(50)).toBe(50);
    expect(helpCacheLimit(1)).toBe(1);
    expect(helpCacheLimit(500)).toBe(500);
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 60, '50', null, undefined, {}]) {
      expect(helpCacheLimit(bad)).toBeNull();
    }
  });
});

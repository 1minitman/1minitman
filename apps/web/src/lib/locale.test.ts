import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { dayOf, usd } from './billing-account';
import { catalogueKey, publishedFetcher, syncCatalogue, type Published } from './catalogue';
import type { StorageLike } from './device-id';
import { lookup, setPublished, t } from './i18n';
import {
  activeLocale,
  applyMemberLocale,
  applySignedOutLocale,
  cookieLocale,
  LOCALE_COOKIE,
  memberLocale,
  onLocaleChange,
  setLocale,
  signedOutLocale,
} from './locale';
import { windowTime } from './maintenance';
import { oauthSignInBody } from './oauth';
import { serviceBadge } from './service-badge';

/** A page with cookies and an `<html>` element whose `lang` the tests read. */
const page = (cookie = '') => {
  const doc = { cookie, documentElement: { lang: 'en' } };
  vi.stubGlobal('document', doc);
  return doc;
};

afterEach(() => {
  setLocale('en');
  setPublished({});
  vi.unstubAllGlobals();
});

describe('the web app’s locale (1MM-STD-17 §8.3, P-1090)', () => {
  test('before sign-in: the mm_locale cookie when it is a locale, else en', () => {
    expect(LOCALE_COOKIE).toBe('mm_locale');
    expect(cookieLocale('mm_locale=fr')).toBe('fr');
    expect(cookieLocale('theme=dark; mm_locale=pcm; other=1')).toBe('pcm');
    expect(signedOutLocale('mm_locale=pcm')).toBe('pcm');
    for (const cookies of [
      undefined,
      '',
      'theme=dark',
      'mm_locale=',
      'mm_locale=de',
      'mm_locale=EN',
      'mm_locale=%E0%A4%A',
      'xmm_locale=fr',
    ]) {
      expect(cookieLocale(cookies)).toBeUndefined();
      expect(signedOutLocale(cookies)).toBe('en');
    }
  });

  test('signed in: users.locale from GET /v1/me, en for anything that is not a locale', () => {
    expect(memberLocale({ locale: 'pcm' })).toBe('pcm');
    expect(memberLocale({ locale: 'fr' })).toBe('fr');
    expect(memberLocale({ locale: 'de' })).toBe('en');
    expect(memberLocale({})).toBe('en');
    expect(memberLocale(undefined)).toBe('en');
  });

  test('signing in switches to users.locale over the cookie; signing out goes back to it', () => {
    const doc = page('mm_locale=fr');
    const heard = vi.fn();
    const stop = onLocaleChange(heard);
    applySignedOutLocale();
    expect(activeLocale()).toBe('fr');
    expect(doc.documentElement.lang).toBe('fr');
    applyMemberLocale({ locale: 'pcm' });
    expect(activeLocale()).toBe('pcm');
    expect(doc.documentElement.lang).toBe('pcm');
    applySignedOutLocale();
    expect(activeLocale()).toBe('fr');
    expect(heard.mock.calls).toEqual([['fr'], ['pcm'], ['fr']]);
    // The same locale again is no change.
    setLocale('fr');
    expect(heard).toHaveBeenCalledTimes(3);
    stop();
    doc.cookie = '';
    applySignedOutLocale();
    expect(activeLocale()).toBe('en');
    expect(doc.documentElement.lang).toBe('en');
    expect(heard).toHaveBeenCalledTimes(3);
  });

  test('<html lang> is declared for the active locale (§8 point 3)', () => {
    const doc = page();
    setLocale('pcm');
    expect(doc.documentElement.lang).toBe('pcm');
    setLocale('en');
    expect(doc.documentElement.lang).toBe('en');
  });
});

describe('the published catalogue of the active locale (§8 point 4)', () => {
  const memory = () => {
    const items = new Map<string, string>();
    const store: StorageLike = {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => void items.set(key, value),
    };
    return { items, store };
  };

  test('GET /v1/i18n/{locale} asks for the locale it is given', async () => {
    const get = vi.fn(async () => ({
      data: { version: 2, strings: { 'common.retry': 'Réessayer' } },
    }));
    expect(await publishedFetcher(get)('fr')).toEqual({
      version: 2,
      strings: { 'common.retry': 'Réessayer' },
    });
    expect(get).toHaveBeenCalledWith('/v1/i18n/{locale}', { params: { path: { locale: 'fr' } } });
    expect(await publishedFetcher(async () => ({ data: undefined }))('pcm')).toBeUndefined();
  });

  test('a locale’s catalogue is fetched, kept under its own key and laid over the bundle', async () => {
    const { items, store } = memory();
    const english: Published = { version: 5, strings: { 'common.retry': 'Retry (en)' } };
    items.set(catalogueKey('en'), JSON.stringify(english));
    const fetchPublished = vi.fn(async (): Promise<Published> => ({
      version: 2,
      strings: { 'common.retry': 'Réessayer' },
    }));
    setLocale('fr');
    expect(
      await syncCatalogue(2, { locale: 'fr', storage: store, fetchPublished, apply: setPublished }),
    ).toBe(2);
    expect(fetchPublished).toHaveBeenCalledWith('fr');
    expect(catalogueKey('fr')).toBe('1minitman.i18n.fr');
    expect(JSON.parse(items.get(catalogueKey('fr'))!)).toMatchObject({ version: 2 });
    expect(JSON.parse(items.get(catalogueKey('en'))!)).toEqual(english);
    expect(t('common.retry')).toBe('Réessayer');
    expect(lookup('common.retry')).toBe('Réessayer');
  });
});

describe('text and formats in the active locale', () => {
  test('OAuth sign-in sends the active locale (W-4)', () => {
    const token = { idToken: 'id', nonce: 'n' };
    expect(oauthSignInBody(token, 'device-1', 'pcm')).toEqual({
      id_token: 'id',
      nonce: 'n',
      intent: 'sign_in',
      device_id: 'device-1',
      integrity_token: null,
      locale: 'pcm',
    });
    expect(oauthSignInBody({ ...token, name: { first: 'Ada' } }, 'device-1', 'fr')).toMatchObject({
      locale: 'fr',
      name: { first: 'Ada' },
    });
  });

  test('a window ends in WAT for Lagos (W-6)', () => {
    expect(windowTime('2026-12-11T01:30:00.000Z', 'Africa/Lagos')).toBe('02:30 WAT');
    expect(windowTime('2026-12-11T01:30:00.000Z', 'Africa/Lagos', 'pcm')).toBe('02:30 WAT');
    setLocale('fr');
    expect(windowTime('2026-12-11T01:30:00.000Z', 'UTC')).toBe('01:30 UTC');
  });

  test('days use the medium date of the active locale; prices keep the brand format (W-7, W-8)', () => {
    expect(dayOf('2026-12-23T23:30:00.000Z', 'Africa/Lagos')).toBe('24 Dec 2026');
    expect(dayOf('2026-12-23T23:30:00.000Z', 'Africa/Lagos', 'fr')).toBe('24 déc. 2026');
    setLocale('fr');
    expect(dayOf('2026-12-23T23:30:00.000Z', 'UTC')).toBe('23 déc. 2026');
    expect(usd(250)).toBe('$2.50');
    expect(usd(-167)).toBe('-$1.67');
    expect(usd(249.6)).toBe('$2.50');
  });

  test('the service badges read from catalogue keys (W-2)', () => {
    const checking = serviceBadge({ isPending: true, isError: false });
    expect(checking).toEqual({ key: 'web.status.checking', tone: 'neutral' });
    expect(t(checking.key)).toBe('Checking the service');
    const down = serviceBadge({ isPending: false, isError: true });
    expect(down).toEqual({ key: 'web.status.unreachable', tone: 'error' });
    expect(t(down.key)).toBe('Service not reachable');
    const up = serviceBadge({ isPending: false, isError: false, data: { environment: 'staging' } });
    expect(up.key).toBe('web.status.running');
    expect(up.tone).toBe('success');
    expect(t(up.key, up.values)).toBe('Service running · staging');
  });

  test('a health answer whose environment is not a string is thrown for the error boundary', () => {
    const malformed = { environment: {} } as unknown as { environment: string };
    // A plain Error, as React's own refusal was: the Sentry report names it `Error` (errors.spec).
    expect(() => serviceBadge({ isPending: false, isError: false, data: malformed })).toThrow(
      'environment is not a string',
    );
  });

  test('the tab title before the first page is the catalogue’s (W-3)', () => {
    const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    expect(html).toContain(`<title>${t('web.title')}</title>`);
    expect(html).toContain('<html lang="en">');
  });
});

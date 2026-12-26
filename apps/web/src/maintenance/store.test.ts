import { afterEach, describe, expect, test, vi } from 'vitest';

const GET = vi.fn();
vi.mock('../lib/api', () => ({ api: { GET }, installRequestGuard: vi.fn() }));
vi.stubGlobal('__APP_VERSION__', '0.0.0-test');

const { readConfig } = await import('./store');
const { lookup, setPublished } = await import('../lib/i18n');
const { setLocale } = await import('../lib/locale');

const CONFIG = {
  maintenance: null,
  config: {},
  oauth: {},
  flags: {},
  i18n: { en: 1, pcm: 0, fr: 4 },
};

/** Answers the config, and each locale's published catalogue with its own text. */
const answer = async (path: string, init?: { params?: { path?: { locale?: string } } }) => {
  if (path === '/v1/config') return { data: CONFIG };
  const locale = init?.params?.path?.locale ?? '?';
  return {
    data: { version: locale === 'fr' ? 4 : 1, strings: { 'maintenance.upgrade': `in ${locale}` } },
  };
};

afterEach(() => {
  setLocale('en');
  setPublished({});
  GET.mockReset();
});

describe('the maintenance copy follows the active locale (P-1090)', () => {
  test('the config’s version for the active locale is fetched and shown', async () => {
    GET.mockImplementation(answer);
    setLocale('fr');
    expect(await readConfig()).toBe(true);
    const fetched = GET.mock.calls.filter(([path]) => path === '/v1/i18n/{locale}');
    expect(fetched).toEqual([['/v1/i18n/{locale}', { params: { path: { locale: 'fr' } } }]]);
    expect(lookup('maintenance.upgrade')).toBe('in fr');
  });

  test('a new locale drops the old strings and brings up its own', async () => {
    GET.mockImplementation(answer);
    setLocale('fr');
    await readConfig();
    GET.mockClear();
    setLocale('en');
    expect(lookup('maintenance.upgrade')).toBeUndefined();
    await vi.waitFor(() => expect(lookup('maintenance.upgrade')).toBe('in en'));
    expect(GET).toHaveBeenCalledWith('/v1/i18n/{locale}', { params: { path: { locale: 'en' } } });
  });
});

import {
  createOverlayTranslator,
  OVERLAY_KEYS,
  usableStrings,
  useCatalogueStore,
} from './catalogue';
import { createApiFetch } from './api';
import { createCatalogueSync } from './catalogue-sync';
import { errorFromResponse } from './errors';
import { kv } from './storage/kv';

jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('./sentry', () => ({ reportError: jest.fn() }));

// The published catalogue overlay (MOD-02-MOB-01, P-0714): the bundle is the floor, the
// published strings lie over it where they fit, and a failure keeps what the device has.

const answer = (status: number, data?: unknown, etag: string | null = null) => ({
  data,
  response: new Response(null, { status, headers: etag ? { etag } : {} }),
});
const PUBLISHED = {
  locale: 'en',
  version: 4,
  strings: {
    'common.retry': 'Try once more',
    'pm1.nickname.next': 'Change it again from {date}',
    // Not this app's: other placeholders, an ICU form, an unknown key, an empty value.
    'match.countdown': 'Open for {count, plural, one {# hour} other {# hours}}',
    'nothing.like.this': 'Hello',
    'tabs.specs': '   ',
  },
};

const reset = () => {
  kv.remove(OVERLAY_KEYS.en);
  useCatalogueStore.setState({ overlays: {} });
};
beforeEach(reset);
afterAll(reset);

describe('which published strings are used (P-0714)', () => {
  test('only known keys, with the same placeholders, never empty', () => {
    expect(usableStrings('en', PUBLISHED.strings)).toEqual({
      'common.retry': 'Try once more',
      'pm1.nickname.next': 'Change it again from {date}',
    });
  });

  test('a published ICU plural stands in when it parses and names the same values (P-1085)', () => {
    expect(
      usableStrings('en', {
        // Same value, well formed: used.
        'groups.memberCount': '{count, plural, one {# person here} other {# people here}}',
        // Names another value: kept from the bundle.
        'settings.devices': '{n, plural, one {# device} other {# devices}}',
        // Does not parse: kept from the bundle.
        'likesFilter.applyCount': 'Show {count, plural, one {# person}',
      }),
    ).toEqual({
      'groups.memberCount': '{count, plural, one {# person here} other {# people here}}',
    });
  });

  test('the overlay wins over the bundle; the bundle answers the rest', () => {
    const t = createOverlayTranslator('en', {
      version: 4,
      etag: null,
      strings: { 'common.retry': 'Try once more' },
    });
    expect(t('common.retry')).toBe('Try once more');
    expect(t('tabs.specs')).toBe(createOverlayTranslator('en', undefined)('tabs.specs'));
  });
});

describe('syncing (P-0714)', () => {
  test('fetches a newer publish, keeps it with its ETag, and asks with it next time', async () => {
    const GET = jest.fn(async () => answer(200, PUBLISHED, '"v4"'));
    const sync = createCatalogueSync({ GET });
    await sync('en', 4);
    expect(GET).toHaveBeenCalledWith('/v1/i18n/{locale}', {
      params: { path: { locale: 'en' }, header: undefined },
    });
    const kept = useCatalogueStore.getState().overlays.en;
    expect(kept).toEqual({
      version: 4,
      etag: '"v4"',
      strings: {
        'common.retry': 'Try once more',
        'pm1.nickname.next': 'Change it again from {date}',
      },
    });
    expect(kv.get(OVERLAY_KEYS.en)).toEqual(kept);

    // Already at that version: no call.
    await sync('en', 4);
    expect(GET).toHaveBeenCalledTimes(1);

    // A newer one: asked with the ETag; 304 keeps the overlay. P-1013 (TRX-789): the API client
    // throws on a 304 (not 2xx), with an empty body, as createApiFetch does.
    GET.mockRejectedValueOnce(errorFromResponse(304, undefined, null));
    await sync('en', 5);
    expect(GET).toHaveBeenLastCalledWith('/v1/i18n/{locale}', {
      params: { path: { locale: 'en' }, header: { 'if-none-match': '"v4"' } },
    });
    expect(useCatalogueStore.getState().overlays.en).toEqual(kept);
  });

  // P-1013 (TRX-789): why the 304 is handled where errors land: the API's fetch throws on it.
  test('the API client throws on a 304, with that status', async () => {
    const apiFetch = createApiFetch({
      fetch: async () => new Response(null, { status: 304 }),
      timeoutMs: 1000,
      platform: 'ios',
      version: '1.0.0',
      accessToken: () => null,
    });
    await expect(
      apiFetch(new Request('https://api.example.test/v1/i18n/en')),
    ).rejects.toMatchObject({ status: 304 });
  });

  test('nothing published, a failure, a refusal or a wrong answer: the device keeps what it has', async () => {
    const GET = jest.fn();
    const sync = createCatalogueSync({ GET });
    await sync('en', 0);
    expect(GET).not.toHaveBeenCalled();

    GET.mockRejectedValueOnce(new Error('offline'));
    await expect(sync('en', 2)).resolves.toBeUndefined();
    GET.mockResolvedValueOnce(answer(503));
    await sync('en', 2);
    GET.mockResolvedValueOnce(answer(200, { ...PUBLISHED, locale: 'fr' }));
    await sync('en', 2);
    GET.mockResolvedValueOnce(answer(200, { nope: true }));
    await sync('en', 2);
    expect(useCatalogueStore.getState().overlays.en ?? null).toBeNull();
    expect(kv.get(OVERLAY_KEYS.en)).toBeNull();
  });
});

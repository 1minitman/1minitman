import { afterEach, describe, expect, test, vi } from 'vitest';
import { CATALOGUE_KEY, keptCatalogue, syncCatalogue, type Published } from './catalogue';
import type { StorageLike } from './device-id';
import { lookup, setPublished, t } from './i18n';
import {
  maintenanceOf,
  recheckNeeded,
  statusHost,
  windowTime,
  type MaintenanceWindow,
} from './maintenance';

const WINDOW: MaintenanceWindow = {
  kind: 'maintenance',
  read_only: false,
  message_key: 'maintenance.upgrade',
  until: '2026-12-11T01:30:00.000Z',
  status_page_url: 'https://status.example.test/incidents/1',
};

describe('which state a window gives the web app (plan §6, rules 11 and 12)', () => {
  test('no window: nothing shown, nothing rechecked', () => {
    expect(maintenanceOf(null)).toEqual({ mode: 'none' });
    expect(recheckNeeded({ mode: 'none' })).toBe(false);
  });

  test('maintenance pauses the app; with read_only it stays usable', () => {
    const shown = {
      messageKey: 'maintenance.upgrade',
      until: '2026-12-11T01:30:00.000Z',
      statusUrl: 'https://status.example.test/incidents/1',
    };
    expect(maintenanceOf(WINDOW)).toEqual({ mode: 'paused', ...shown });
    expect(maintenanceOf({ ...WINDOW, read_only: true })).toEqual({ mode: 'readOnly', ...shown });
    expect(recheckNeeded(maintenanceOf(WINDOW))).toBe(true);
  });

  test('offline_banner is a banner; read_only on it makes it read-only', () => {
    expect(maintenanceOf({ ...WINDOW, kind: 'offline_banner' }).mode).toBe('banner');
    expect(maintenanceOf({ ...WINDOW, kind: 'offline_banner', read_only: true }).mode).toBe(
      'readOnly',
    );
  });

  test('the update kinds never apply to the web, except a read_only flag the API enforces', () => {
    for (const kind of ['required_update', 'recommended_update'] as const) {
      expect(maintenanceOf({ ...WINDOW, kind })).toEqual({ mode: 'none' });
      expect(maintenanceOf({ ...WINDOW, kind, read_only: true }).mode).toBe('readOnly');
    }
  });

  test('only an https status page is linked', () => {
    for (const url of ['http://status.example.test', 'javascript:alert(1)', 'not a url', null]) {
      expect(maintenanceOf({ ...WINDOW, status_page_url: url })).toMatchObject({ statusUrl: null });
    }
    expect(statusHost('https://status.example.test/incidents/1')).toBe('status.example.test');
  });

  test('the end time reads as OB1 shows it, in the reader’s zone', () => {
    // P-1093 (survey W-6): Nigerian English names Lagos time WAT, as the copy says.
    expect(windowTime('2026-12-11T01:30:00.000Z', 'Africa/Lagos')).toBe('02:30 WAT');
    expect(windowTime('2026-12-11T01:30:00.000Z', 'UTC')).toBe('01:30 UTC');
  });
});

describe('the published catalogue (MOD-02-WEB-03 item 5)', () => {
  afterEach(() => setPublished({}));

  const memory = (initial?: Published) => {
    const items = new Map<string, string>();
    if (initial) items.set(CATALOGUE_KEY, JSON.stringify(initial));
    const store: StorageLike = {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => void items.set(key, value),
    };
    return { items, store };
  };
  const published = (version: number, text = 'Back soon.'): Published => ({
    version,
    strings: { 'maintenance.upgrade': text, 'common.retry': 'Retry now' },
  });

  test('a newer version is fetched, kept and laid over the bundle', async () => {
    const { items, store } = memory();
    const apply = vi.fn(setPublished);
    const fetchPublished = vi.fn(async () => published(3));
    expect(await syncCatalogue(3, { storage: store, fetchPublished, apply })).toBe(3);
    expect(fetchPublished).toHaveBeenCalledTimes(1);
    expect(JSON.parse(items.get(CATALOGUE_KEY)!)).toEqual(published(3));
    expect(lookup('maintenance.upgrade')).toBe('Back soon.');
    expect(t('common.retry')).toBe('Retry now');
  });

  test('a kept copy as new as the config wants is used without a fetch', async () => {
    const { store } = memory(published(3, 'Kept.'));
    const fetchPublished = vi.fn(async () => published(4));
    expect(await syncCatalogue(3, { storage: store, fetchPublished, apply: setPublished })).toBe(3);
    expect(fetchPublished).not.toHaveBeenCalled();
    expect(lookup('maintenance.upgrade')).toBe('Kept.');
  });

  test('no version named: the kept copy only', async () => {
    const fetchPublished = vi.fn(async () => published(1));
    expect(
      await syncCatalogue(undefined, { storage: undefined, fetchPublished, apply: setPublished }),
    ).toBeUndefined();
    expect(fetchPublished).not.toHaveBeenCalled();
  });

  test('a failed or malformed fetch keeps what is there', async () => {
    const { store } = memory(published(2, 'Kept.'));
    for (const fetchPublished of [
      async () => Promise.reject(new TypeError('Failed to fetch')),
      async () => undefined,
      async () => ({ version: 3, strings: { a: 1 } }) as unknown as Published,
    ]) {
      expect(await syncCatalogue(3, { storage: store, fetchPublished, apply: setPublished })).toBe(
        2,
      );
      expect(lookup('maintenance.upgrade')).toBe('Kept.');
    }
  });

  test('storage that is corrupt, blocked or full does not stop the strings', async () => {
    expect(keptCatalogue({ getItem: () => '{not json', setItem: () => undefined })).toBeUndefined();
    expect(keptCatalogue({ getItem: () => '{"version":"1"}', setItem: () => undefined })).toBe(
      undefined,
    );
    const full: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('full', 'QuotaExceededError');
      },
    };
    expect(
      await syncCatalogue(1, {
        storage: full,
        fetchPublished: async () => published(1),
        apply: setPublished,
      }),
    ).toBe(1);
    expect(lookup('maintenance.upgrade')).toBe('Back soon.');
  });

  test('lookup: published, else bundled, else undefined; values fill in', () => {
    expect(lookup('maintenance.upgrade')).toBeUndefined();
    expect(lookup('maintenance.expectedBack', { time: '02:30 WAT' })).toBe(
      'Expected back by 02:30 WAT',
    );
    setPublished({ 'maintenance.title': 'Back in a moment' });
    expect(lookup('maintenance.title')).toBe('Back in a moment');
  });
});

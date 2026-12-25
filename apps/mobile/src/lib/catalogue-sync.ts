import { I18nCatalogueSchema } from '@1minitman/contracts';
import type { Locale } from '@1minitman/i18n';
import { useEffect } from 'react';
import { usePreferencesStore } from '@/stores/preferences';
import { unsignedApi } from './auth/session';
import { OVERLAY_KEYS, usableStrings, useCatalogueStore, type Overlay } from './catalogue';
import { useConfigStore } from './config';
import { isAppError } from './errors';
import { kv } from './storage/kv';

// The network side of the catalogue overlay (P-0714): see catalogue.ts. Kept apart so screens
// that only translate do not load the API client.

type CatalogueClient = {
  GET: (
    path: '/v1/i18n/{locale}',
    init: { params: { path: { locale: Locale }; header?: { 'if-none-match'?: string } } },
  ) => Promise<{ data?: unknown; response: Response }>;
};

/**
 * Brings the overlay of `locale` up to `published` (the config's `i18n[locale]`). Never throws:
 * the bundle and any overlay already kept stay when the network or the answer fails.
 */
export const createCatalogueSync =
  (client: CatalogueClient) =>
  async (locale: Locale, published: number): Promise<void> => {
    const kept = useCatalogueStore.getState().overlays[locale] ?? null;
    if (published === 0 || (kept && kept.version >= published)) return;
    try {
      const answered = await client.GET('/v1/i18n/{locale}', {
        params: {
          path: { locale },
          header: kept?.etag ? { 'if-none-match': kept.etag } : undefined,
        },
      });
      if (!answered.response.ok) return;
      const parsed = I18nCatalogueSchema.safeParse(answered.data);
      if (!parsed.success || parsed.data.locale !== locale) return;
      const overlay: Overlay = {
        version: parsed.data.version,
        etag: answered.response.headers.get('etag'),
        strings: usableStrings(locale, parsed.data.strings),
      };
      kv.set(OVERLAY_KEYS[locale], overlay);
      useCatalogueStore.getState().set(locale, overlay);
    } catch (thrown) {
      // P-1013 (TRX-789): `createApiFetch` throws on every status that is not 2xx, so a 304 (the
      // ETag matched) arrives here, as an error with status 304, never as an answer: the overlay
      // kept is current, so it stays.
      if (isAppError(thrown) && thrown.status === 304) return;
      // Anything else: the bundle is the floor.
    }
  };

export const syncCatalogue = createCatalogueSync(unsignedApi as unknown as CatalogueClient);

/** Keeps the member's language's overlay up to the published version the config names. */
export const useCatalogueSync = (sync: typeof syncCatalogue = syncCatalogue) => {
  const locale = usePreferencesStore((state) => state.locale);
  const published = useConfigStore((state) => state.config?.i18n[locale] ?? 0);
  useEffect(() => {
    void sync(locale, published);
  }, [sync, locale, published]);
};

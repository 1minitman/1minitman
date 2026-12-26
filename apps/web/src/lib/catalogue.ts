import { DEFAULT_LOCALE, type Locale } from '@1minitman/i18n';
import type { StorageLike } from './device-id';

/**
 * The published catalogue (MOD-02-WEB-03, MOD-02 plan §6: "uses the same catalogue loader"), of
 * the active locale (P-1090, 1MM-STD-17 §8 point 4). The bundle comes first. When
 * `GET /v1/config` names a newer published version for the locale (`i18n.<locale>`),
 * `GET /v1/i18n/<locale>` is fetched, kept in localStorage with its version, and laid over the
 * bundle; the next load starts from the kept copy. A shared loader for the web and the app is a
 * follow-up (coordinator, 10 Dec 2026).
 */
export const catalogueKey = (locale: Locale) => `1minitman.i18n.${locale}`;
export const CATALOGUE_KEY = catalogueKey(DEFAULT_LOCALE);

export interface Published {
  version: number;
  strings: Record<string, string>;
}

const isPublished = (value: unknown): value is Published => {
  if (typeof value !== 'object' || value === null) return false;
  const { version, strings } = value as Record<string, unknown>;
  return (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    typeof strings === 'object' &&
    strings !== null &&
    Object.values(strings).every((text) => typeof text === 'string')
  );
};

/** The kept copy, or undefined when there is none or it cannot be read. */
export const keptCatalogue = (
  storage: StorageLike | undefined,
  locale: Locale = DEFAULT_LOCALE,
): Published | undefined => {
  try {
    const raw = storage?.getItem(catalogueKey(locale));
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    return isPublished(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export interface CatalogueOptions {
  /** The catalogue to bring up; English when unset. */
  locale?: Locale;
  storage: StorageLike | undefined;
  /** `GET /v1/i18n/{locale}`; undefined when it could not be read. */
  fetchPublished: (locale: Locale) => Promise<Published | undefined>;
  /** Lays the strings over the bundle (`setPublished`). */
  apply: (strings: Readonly<Record<string, string>>) => void;
}

/**
 * Brings the locale's catalogue up to `wanted` (the config's `i18n.<locale>`). Returns the version
 * in use. A failed fetch keeps what is there: the bundle, or the kept copy.
 */
export const syncCatalogue = async (
  wanted: number | undefined,
  { locale = DEFAULT_LOCALE, storage, fetchPublished, apply }: CatalogueOptions,
): Promise<number | undefined> => {
  const kept = keptCatalogue(storage, locale);
  if (kept) apply(kept.strings);
  if (wanted === undefined || (kept && kept.version >= wanted)) return kept?.version;
  const fresh = await fetchPublished(locale).catch(() => undefined);
  if (!fresh || !isPublished(fresh)) return kept?.version;
  apply(fresh.strings);
  try {
    storage?.setItem(catalogueKey(locale), JSON.stringify(fresh));
  } catch {
    // Storage full or blocked: the strings still apply for this page.
  }
  return fresh.version;
};

/** The part of the member client `publishedFetcher` uses: `GET /v1/i18n/{locale}`. */
export type GetPublished = (
  path: '/v1/i18n/{locale}',
  init: { params: { path: { locale: Locale } } },
) => Promise<{ data?: { version: number; strings: Record<string, string> } | undefined }>;

/** `fetchPublished` over the member client: the catalogue of the locale asked for. */
export const publishedFetcher =
  (get: GetPublished) =>
  async (locale: Locale): Promise<Published | undefined> => {
    const { data } = await get('/v1/i18n/{locale}', { params: { path: { locale } } });
    return data ? { version: data.version, strings: data.strings } : undefined;
  };

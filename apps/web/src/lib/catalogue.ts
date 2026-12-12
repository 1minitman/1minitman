import type { StorageLike } from './device-id';

/**
 * The published catalogue (MOD-02-WEB-03, MOD-02 plan §6: "uses the same catalogue loader").
 * The bundle's English comes first. When `GET /v1/config` names a newer published version
 * (`i18n.en`), `GET /v1/i18n/en` is fetched, kept in localStorage with its version, and laid over
 * the bundle; the next load starts from the kept copy. A shared loader for the web and the app is
 * a follow-up (coordinator, 10 Dec 2026).
 */
export const CATALOGUE_KEY = '1minitman.i18n.en';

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
export const keptCatalogue = (storage: StorageLike | undefined): Published | undefined => {
  try {
    const raw = storage?.getItem(CATALOGUE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    return isPublished(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export interface CatalogueOptions {
  storage: StorageLike | undefined;
  /** `GET /v1/i18n/en`; undefined when it could not be read. */
  fetchPublished: () => Promise<Published | undefined>;
  /** Lays the strings over the bundle (`setPublished`). */
  apply: (strings: Readonly<Record<string, string>>) => void;
}

/**
 * Brings the catalogue up to `wanted` (the config's `i18n.en`). Returns the version in use.
 * A failed fetch keeps what is there: the bundle, or the kept copy.
 */
export const syncCatalogue = async (
  wanted: number | undefined,
  { storage, fetchPublished, apply }: CatalogueOptions,
): Promise<number | undefined> => {
  const kept = keptCatalogue(storage);
  if (kept) apply(kept.strings);
  if (wanted === undefined || (kept && kept.version >= wanted)) return kept?.version;
  const fresh = await fetchPublished().catch(() => undefined);
  if (!fresh || !isPublished(fresh)) return kept?.version;
  apply(fresh.strings);
  try {
    storage?.setItem(CATALOGUE_KEY, JSON.stringify(fresh));
  } catch {
    // Storage full or blocked: the strings still apply for this page.
  }
  return fresh.version;
};

import type { MessageKey } from '@1minitman/i18n';
import { useMemo } from 'react';
import { usePreferencesStore } from '@/stores/preferences';
import { createOverlayTranslator, useCatalogueStore } from './catalogue';

/**
 * Words come from the bundled catalogue, so screens that must work with no network (A0, A0·E)
 * always have them, with the published overlay laid over it when there is one (P-0714,
 * catalogue.ts). The language is the one in the device's preferences (`locale`), and every
 * screen that calls this hook is drawn again when it or the overlay changes. A key the language
 * does not have yet falls back to English inside the catalogue.
 */
export const useTranslate = (): ((key: MessageKey) => string) => {
  const locale = usePreferencesStore((state) => state.locale);
  const overlay = useCatalogueStore((state) => state.overlays[locale] ?? undefined);
  return useMemo(() => createOverlayTranslator(locale, overlay), [locale, overlay]);
};

/** The plan's name for the same hook (MOD-02 §7). */
export const useTranslator = useTranslate;

/**
 * The message for a key that may be newer than this build's catalogue (an error code the API
 * added later): the wording of `fallback` is used instead, as 1MM-STD-13 section 5 rule 3 says.
 */
export const messageOr = (
  t: (key: MessageKey) => string,
  key: string,
  fallback: MessageKey,
): string => (t(key as MessageKey) as string | undefined) ?? t(fallback);

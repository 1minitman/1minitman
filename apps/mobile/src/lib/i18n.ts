import { createTranslator, type MessageKey } from '@1minitman/i18n';
import { useMemo } from 'react';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * Words come from the bundled catalogue, so screens that must work with no network (A0, A0·E)
 * always have them. The language is the one in the device's preferences (`locale`), and every
 * screen that calls this hook is drawn again when it changes. A key the language does not have
 * yet falls back to English inside the catalogue.
 */
export const useTranslate = (): ((key: MessageKey) => string) => {
  const locale = usePreferencesStore((state) => state.locale);
  return useMemo(() => createTranslator(locale), [locale]);
};

/**
 * The message for a key that may be newer than this build's catalogue (an error code the API
 * added later): the wording of `fallback` is used instead, as 1MM-STD-13 section 5 rule 3 says.
 */
export const messageOr = (
  t: (key: MessageKey) => string,
  key: string,
  fallback: MessageKey,
): string => (t(key as MessageKey) as string | undefined) ?? t(fallback);

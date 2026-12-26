import type { MessageKey } from '@1minitman/i18n';
import { useMemo } from 'react';
import { usePreferencesStore } from '@/stores/preferences';
import { createOverlayTranslator, useCatalogueStore } from './catalogue';
import { messageKeyFor, type AppError } from './errors';
import { fillMessage } from './format';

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

/**
 * The message a person reads for a refusal (1MM-STD-13 section 6.1), with the values its wording
 * names filled in (P-1012, TRX-788): `{seconds}` from a 429's `Retry-After`, `{request_id}`.
 * Every screen shows a refusal through this, never `messageOr(t, messageKeyFor(e))` alone, which
 * leaves "{seconds}" in the text.
 */
export const errorText = (
  t: (key: MessageKey) => string,
  error: AppError,
  fallback: MessageKey = 'error.internal',
): string =>
  fillMessage(messageOr(t, messageKeyFor(error), fallback), {
    ...(error.retryAfterSeconds !== null ? { seconds: error.retryAfterSeconds } : {}),
    ...(error.requestId ? { request_id: error.requestId } : {}),
  });

/**
 * A 422's message for one field (`errors[].path`), worded by its code (`error.field.<code>`)
 * with the field's label, or null when the answer names no error for it (P-1012, X2).
 */
export const fieldErrorText = (
  t: (key: MessageKey) => string,
  error: AppError | null,
  path: string,
  label: string,
): string | null => {
  const found = error?.fields.find((field) => field.path === path);
  return found ? fillMessage(t(`error.field.${found.code}` as MessageKey), { label }) : null;
};

/**
 * A 422's first field error, worded with `label`, for a screen of choices with one error line
 * (no input per field); null when the answer names no field (P-1012, X2).
 */
export const firstFieldErrorText = (
  t: (key: MessageKey) => string,
  error: AppError | null,
  label: string,
): string | null => {
  const found = error?.fields[0];
  return found ? fillMessage(t(`error.field.${found.code}` as MessageKey), { label }) : null;
};

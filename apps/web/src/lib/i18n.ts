import { formatMessage, translate, type MessageKey } from '@1minitman/i18n';
import { useSyncExternalStore } from 'react';
import { activeLocale, onLocaleChange } from './locale';

/**
 * Catalogue text for the web app, in the active locale (`locale.ts`, 1MM-STD-17 §8.3): a key the
 * locale's catalogue lacks reads in English. Every catalogue ships in the bundle, so it is there
 * when the API is not. The published catalogue of the active locale
 * (`GET /v1/i18n/{locale}`, admin-managed) is laid over it by `catalogue.ts` (MOD-02-WEB-03):
 * a published string wins over the bundled one.
 *
 * `{name}` placeholders and ICU plurals are filled from `values` (P-1085, GAP-STD17-01); some
 * counted messages still have `.one` and `.other` keys: see `counted`.
 */
let published: Readonly<Record<string, string>> = {};

// A new locale or a new published catalogue changes the text: `useCatalogue` renders again.
let revision = 0;
const listeners = new Set<() => void>();
const changed = () => {
  revision += 1;
  for (const listener of listeners) listener();
};
onLocaleChange(changed);

/** Lays the published strings over the bundle. */
export const setPublished = (strings: Readonly<Record<string, string>>) => {
  published = strings;
  changed();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Renders the caller again when the locale or the published catalogue changes. */
export const useCatalogue = () => useSyncExternalStore(subscribe, () => revision);

// P-1085 (GAP-STD17-01): ICU plurals as well as `{name}` places; a place with no value stays.
const fill = (message: string, values?: Record<string, string | number>) =>
  values ? formatMessage(activeLocale(), message, values) : message;

export const t = (key: MessageKey, values?: Record<string, string | number>): string =>
  fill(published[key] ?? translate(activeLocale(), key), values);

/**
 * A key the API names at run time (a maintenance window's `message_key`): the published text,
 * else the bundled one, else undefined so the caller can fall back.
 */
export const lookup = (key: string, values?: Record<string, string | number>) => {
  const message =
    published[key] ?? (translate(activeLocale(), key as MessageKey) as string | undefined);
  return message === undefined ? undefined : fill(message, values);
};

/**
 * A counted message. A key folded into one ICU plural (P-1085) is used as it is; the others still
 * have `.one` and `.other` forms, picked here in English until P-1093 folds them too.
 */
export const counted = (
  base: string,
  count: number,
  values: Record<string, string | number> = {},
): string =>
  (translate(activeLocale(), base as MessageKey) as string | undefined) !== undefined
    ? t(base as MessageKey, values)
    : t(`${base}.${count === 1 ? 'one' : 'other'}` as MessageKey, values);

export type { MessageKey };

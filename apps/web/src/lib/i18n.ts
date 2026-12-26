import { DEFAULT_LOCALE, formatMessage, translate, type MessageKey } from '@1minitman/i18n';

/**
 * Catalogue text for the web app. English until the language setting is built (1MM-STD-17).
 * The catalogue ships in the bundle, so it is there when the API is not. The published catalogue
 * (`GET /v1/i18n/{locale}`, admin-managed) is laid over it by `catalogue.ts` (MOD-02-WEB-03):
 * a published string wins over the bundled one.
 *
 * `{name}` placeholders and ICU plurals are filled from `values` (P-1085, GAP-STD17-01): a counted
 * message is one ICU key, never `.one` and `.other` (P-1093).
 */
let published: Readonly<Record<string, string>> = {};

/** Lays the published strings over the bundle. */
export const setPublished = (strings: Readonly<Record<string, string>>) => {
  published = strings;
};

// P-1085 (GAP-STD17-01): ICU plurals as well as `{name}` places; a place with no value stays.
const fill = (message: string, values?: Record<string, string | number>) =>
  values ? formatMessage(DEFAULT_LOCALE, message, values) : message;

export const t = (key: MessageKey, values?: Record<string, string | number>): string =>
  fill(published[key] ?? translate(DEFAULT_LOCALE, key), values);

/**
 * A key the API names at run time (a maintenance window's `message_key`): the published text,
 * else the bundled one, else undefined so the caller can fall back.
 */
export const lookup = (key: string, values?: Record<string, string | number>) => {
  const message =
    published[key] ?? (translate(DEFAULT_LOCALE, key as MessageKey) as string | undefined);
  return message === undefined ? undefined : fill(message, values);
};

export type { MessageKey };

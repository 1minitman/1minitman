import { DEFAULT_LOCALE, formatMessage, translate, type MessageKey } from '@1minitman/i18n';

/**
 * Console text. Stage A reads the catalogue bundled in `@1minitman/i18n`, in English only
 * (GAP-MOD00-03 covers delivery from the API). `{name}` placeholders are filled from `values`;
 * the catalogue has no plural rules yet (GAP-STD17-01), so messages are worded to need none.
 */
// P-1094 (GAP-STD17-01): ICU plurals as well as `{name}` places; a place with no value stays.
export const t = (key: MessageKey, values?: Record<string, string | number>): string => {
  const message = translate(DEFAULT_LOCALE, key);
  return values ? formatMessage(DEFAULT_LOCALE, message, values) : message;
};

export type { MessageKey };

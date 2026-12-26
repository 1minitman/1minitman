import { formatMessage, formattingLocale, isLocale } from '@1minitman/i18n';
import { usePreferencesStore } from '@/stores/preferences';
/**
 * Fills a catalogue message in the member's language: `{name}` places, and ICU plurals by that
 * language's rules (P-1085, GAP-STD17-01). A place with no value is left as written, so a missing
 * value is seen in review instead of printing "undefined".
 */
export const fillMessage = (message: string, values: Record<string, string | number>): string =>
  formatMessage(usePreferencesStore.getState().locale, message, values);

/**
 * A value that never occurs in copy, for a sentence drawn in parts around one value (an address
 * in bold): fill with this, then split on it (P-1085: ICU fills every value at once).
 */
export const EMAIL_MARK = '\u0000';

/**
 * The tag `Intl` formats dates and numbers with for an app language: the one map in
 * `packages/i18n` (1MM-STD-17 section 6, `formattingLocale`; P-1085, survey M-13). English and
 * Naijá read as Nigerian English (no engine has `pcm` data), French as French. Anything else
 * passes through.
 */
export const dateLocale = (locale: string): string =>
  isLocale(locale) ? formattingLocale(locale) : locale;

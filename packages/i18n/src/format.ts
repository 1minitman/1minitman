import type { Locale } from './index';

// Formatting for text rendered on the server (push, e-mail, the invoice PDF), by 1MM-STD-17 §6
// (P-1083, TRX-859). One place for each rule, so a decision on a gap changes one function.

/**
 * The `Intl` locale each app locale formats numbers and dates with (1MM-STD-17 §6, the
 * recommendation of GAP-STD17-04): Nigerian Pidgin reads as Nigerian English, because device ICU
 * data for `pcm` is not dependable.
 */
const FORMATTING_LOCALES: Record<Locale, string> = { en: 'en-NG', fr: 'fr', pcm: 'en-NG' };

export const formattingLocale = (locale: Locale): string => FORMATTING_LOCALES[locale];

/** A member's zone when `profiles.timezone` is missing or unknown (1MM-STD-17 §6, [SQL]). */
export const DEFAULT_TIME_ZONE = 'Africa/Lagos';

const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/**
 * A day in the locale's medium form, the month as a word ("24 Nov 2026", "24 nov. 2026"), never
 * all-numeric (1MM-STD-17 §6), on the calendar of `timeZone`. A locale or zone that is not one
 * (a stale row) falls back to English and `Africa/Lagos`.
 */
export const formatMediumDate = (
  at: Date,
  locale: string,
  timeZone: string = DEFAULT_TIME_ZONE,
): string =>
  new Intl.DateTimeFormat(
    Object.hasOwn(FORMATTING_LOCALES, locale)
      ? FORMATTING_LOCALES[locale as Locale]
      : FORMATTING_LOCALES.en,
    {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE,
    },
  ).format(at);

/**
 * US cents in the brand format: the symbol and two decimals ("$9.75", "-$1.67"), in every locale.
 * 1MM-STD-17 §6: the French locale's own currency format differs (GAP-STD17-02); until that gap is
 * decided the brand format is used everywhere, so this is the one place to change when it is.
 */
export const formatUsd = (cents: number): string => {
  if (!Number.isInteger(cents)) throw new RangeError('an amount must be whole cents');
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};

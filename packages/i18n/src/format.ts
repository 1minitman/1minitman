import { IntlMessageFormat } from 'intl-messageformat';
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

// Plurals in catalogue messages (P-1085, TRX-861; GAP-STD17-01).

/**
 * The language whose plural rules a message follows: the bare language, never a region. Plural
 * rules follow the language (Nigerian and British English count alike), and a region tag makes
 * the phone's plural-rules polyfill ask for `Intl.Locale`, which Hermes lacks (P-1085 probe).
 */
export const PLURAL_LOCALE: Record<Locale, string> = { en: 'en', pcm: 'en', fr: 'fr' };

type Values = Record<string, string | number>;

/** `{name}` places only: a place with no value is left as written, so a gap shows in review. */
const fillPlain = (message: string, values: Values): string =>
  message.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );

/** A message with an ICU argument (`{count, plural, …}`, `select`), not just `{name}` places. */
const ICU_ARGUMENT = /\{\s*\w+\s*,\s*(plural|selectordinal|select)\s*,/;

const compiled = new Map<string, IntlMessageFormat | null>();

const tryCompile = (message: string, locale: string): IntlMessageFormat | null => {
  try {
    return new IntlMessageFormat(message, locale);
  } catch {
    return null;
  }
};

const compile = (message: string, locale: string): IntlMessageFormat | null => {
  const id = `${locale}\u0000${message}`;
  if (!compiled.has(id)) compiled.set(id, tryCompile(message, locale));
  return compiled.get(id) ?? null;
};

/**
 * Fills a catalogue message for `locale` (GAP-STD17-01, P-1085). Plain `{name}` messages are
 * filled as before. A message with an ICU plural or select is formatted by its locale's plural
 * rules ("1 member", "2 members"; French 0 is singular). A message that does not parse, or that
 * misses a value, falls back to the plain fill rather than throwing at a member.
 */
export const formatMessage = (locale: Locale, message: string, values: Values = {}): string => {
  if (!ICU_ARGUMENT.test(message)) return fillPlain(message, values);
  const format = compile(message, PLURAL_LOCALE[locale]);
  if (format === null) return fillPlain(message, values);
  try {
    const out = format.format(values);
    return typeof out === 'string' ? out : fillPlain(message, values);
  } catch {
    return fillPlain(message, values);
  }
};

/**
 * The values a message names: `{name}` places and ICU arguments (`{count, plural, …}`), each once,
 * sorted. Two wordings of one key must name the same values to stand in for each other.
 */
export const argumentNames = (message: string): string[] =>
  [
    ...new Set([...message.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)].map((m) => m[1] as string)),
  ].sort();

/** Whether a message is well formed: plain `{name}` text always is; ICU must parse. */
export const isWellFormed = (message: string): boolean =>
  !ICU_ARGUMENT.test(message) || compile(message, 'en') !== null;

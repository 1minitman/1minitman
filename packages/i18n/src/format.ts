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
 * Whole units with a comma every three digits ("1,000", "15,000", "999"): the brand's thousands
 * separator, the same in every locale (owner, 31 Dec 2026; P-1373, TRX-1148).
 */
const grouped = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * US cents in the brand format: the symbol, thousands grouped with commas, and two decimals
 * ("$9.75", "$1,000.00", "-$1,234.56"), in every locale (P-1373: the owner's grouping decision,
 * 31 Dec 2026). 1MM-STD-17 §6: the French locale's own currency format differs (GAP-STD17-02);
 * until that gap is decided the brand format is used everywhere, so this is the one place to
 * change when it is.
 */
export const formatUsd = (cents: number): string => {
  if (!Number.isInteger(cents)) throw new RangeError('an amount must be whole cents');
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}$${grouped(String(Math.floor(abs / 100)))}.${String(abs % 100).padStart(2, '0')}`;
};

/** The currency codes this runtime knows (ISO 4217); `Intl` formats any well-formed code. */
let KNOWN: Set<string> | null = null;

/** The ISO 4217 exponent of a three-letter currency code, or null when `Intl` does not know it. */
const exponentOf = (code: string): number | null => {
  KNOWN ??= new Set(Intl.supportedValuesOf('currency'));
  if (!KNOWN.has(code)) return null;
  try {
    const options = new Intl.NumberFormat('en', {
      style: 'currency',
      currency: code,
    }).resolvedOptions();
    return options.maximumFractionDigits ?? null;
  } catch {
    return null;
  }
};

/**
 * P-1331 (TRX-1105; TRX-030, GAP-STD15-02): a charged amount (`transactions.charged_amount_minor`
 * and `charged_currency`) as the API returns it pre-formatted, `charged_display`, so a client never
 * needs the exponent. US dollars in the brand format (`$9.75`, as `formatUsd`); any other
 * three-letter code by its ISO 4217 exponent, the whole part grouped with commas (P-1373), then
 * the code, with no symbol and the same in every locale (`15,000.00 NGN`, `1,200 JPY`). Null when either is missing, or when the code
 * is not three letters or not one `Intl` knows: TRX-030 states the exponent for three-letter codes
 * only, and `charged_currency` allows 3 to 5 letters.
 */
export const formatCharged = (
  amountMinor: number | null,
  currency: string | null,
): string | null => {
  if (amountMinor === null || currency === null || !Number.isInteger(amountMinor)) return null;
  const code = currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return null;
  if (code === 'USD') return formatUsd(amountMinor);
  const exponent = exponentOf(code);
  if (exponent === null) return null;
  const sign = amountMinor < 0 ? '-' : '';
  const digits = String(Math.abs(amountMinor)).padStart(exponent + 1, '0');
  const whole = grouped(digits.slice(0, digits.length - exponent));
  const fraction = exponent > 0 ? `.${digits.slice(digits.length - exponent)}` : '';
  return `${sign}${whole}${fraction} ${code}`;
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

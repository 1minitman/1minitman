import { describe, expect, test } from 'bun:test';
import en from './locales/en';
import {
  argumentNames,
  DEFAULT_TIME_ZONE,
  formatMediumDate,
  formatMessage,
  formattingLocale,
  formatCharged,
  formatUsd,
  isWellFormed,
  LOCALES,
  PLURAL_LOCALE,
} from './index';

// P-1083 (TRX-859): 1MM-STD-17 §6 for text rendered on the server.
describe('formatting by 1MM-STD-17 §6 (P-1083)', () => {
  test('the formatting locale: en and pcm as en-NG, fr as fr (GAP-STD17-04)', () => {
    expect(Object.fromEntries(LOCALES.map((l) => [l, formattingLocale(l)]))).toEqual({
      en: 'en-NG',
      pcm: 'en-NG',
      fr: 'fr',
    });
  });

  test('a medium date with the month as a word, on the calendar of the member’s zone', () => {
    const at = new Date('2027-01-10T23:30:00Z');
    expect(DEFAULT_TIME_ZONE).toBe('Africa/Lagos');
    // 23:30 UTC is already the 11th in Lagos (UTC+1), still the 10th in London.
    expect(formatMediumDate(at, 'en')).toBe('11 Jan 2027');
    expect(formatMediumDate(at, 'en', 'Europe/London')).toBe('10 Jan 2027');
    expect(formatMediumDate(at, 'fr', 'Europe/London')).toBe('10 janv. 2027');
    expect(formatMediumDate(at, 'pcm', 'Europe/London')).toBe('10 Jan 2027');
  });

  test('an unknown locale or zone falls back to English and Africa/Lagos', () => {
    const at = new Date('2027-01-10T23:30:00Z');
    expect(formatMediumDate(at, 'de', 'Not/AZone')).toBe('11 Jan 2027');
    expect(formatMediumDate(at, 'constructor', '')).toBe('11 Jan 2027');
  });

  test('money in the brand format in every locale (GAP-STD17-02): symbol and two decimals', () => {
    expect([975, 250, 100, 5, 0, 97_500, -167].map(formatUsd)).toEqual([
      '$9.75',
      '$2.50',
      '$1.00',
      '$0.05',
      '$0.00',
      '$975.00',
      '-$1.67',
    ]);
    expect(() => formatUsd(1.5)).toThrow();
  });

  test('P-1373: thousands grouped with commas, the same in every locale (owner, 31 Dec 2026)', () => {
    expect(
      [99_999, 100_000, 123_456, 100_000_000, 123_456_789_01, -100_000, -123_456].map(formatUsd),
    ).toEqual([
      '$999.99',
      '$1,000.00',
      '$1,234.56',
      '$1,000,000.00',
      '$123,456,789.01',
      '-$1,000.00',
      '-$1,234.56',
    ]);
  });
});

// P-1085 (TRX-861): plurals.
const MEMBERS = '{count, plural, one {# member} other {# members}}';

test('plurals use the bare language, never a region (Hermes has no Intl.Locale)', () => {
  expect(Object.values(PLURAL_LOCALE).every((tag) => !tag.includes('-'))).toBe(true);
  expect(PLURAL_LOCALE.pcm).toBe('en');
});

describe('formatMessage (GAP-STD17-01)', () => {
  test('plurals follow the language: English 1 is singular, French 0 is too', () => {
    expect(formatMessage('en', MEMBERS, { count: 1 })).toBe('1 member');
    expect(formatMessage('en', MEMBERS, { count: 0 })).toBe('0 members');
    expect(formatMessage('en', MEMBERS, { count: 2 })).toBe('2 members');
    expect(formatMessage('fr', MEMBERS, { count: 0 })).toBe('0 member');
    expect(formatMessage('pcm', MEMBERS, { count: 1 })).toBe('1 member');
  });

  test('plain {name} messages fill as before, apostrophes untouched', () => {
    expect(formatMessage('en', "{name}'s {thing}", { name: 'Amaka', thing: 'spec' })).toBe(
      "Amaka's spec",
    );
  });

  test('a missing value is left as written, plain or plural, never thrown', () => {
    expect(formatMessage('en', 'Hi {name}', {})).toBe('Hi {name}');
    expect(formatMessage('en', `${MEMBERS} in {group}`, {})).toContain('{group}');
  });

  test('a message that will not parse falls back to the plain fill', () => {
    expect(formatMessage('en', '{count, plural, one {# x}', { count: 1 })).toBe(
      '{count, plural, one {# x}',
    );
  });

  test('every English ICU message parses and formats at 0, 1 and 2 in each language', () => {
    const icu = Object.entries(en as Record<string, string>).filter(([, message]) =>
      /\{\s*\w+\s*,\s*(plural|select)/.test(message),
    );
    expect(icu.length).toBeGreaterThan(0);
    for (const [key, message] of icu) {
      const names = [...message.matchAll(/\{\s*(\w+)\s*[,}]/g)].map((m) => m[1] as string);
      for (const count of [0, 1, 2]) {
        const values = Object.fromEntries(names.map((name) => [name, count]));
        for (const locale of ['en', 'fr', 'pcm'] as const) {
          const out = formatMessage(locale, message, values);
          expect({ key, out }).toEqual({ key, out: expect.not.stringContaining('plural,') });
        }
      }
    }
  });
});

describe('which wordings may stand in for each other (P-1085)', () => {
  test('argumentNames: places and ICU arguments, each once, sorted', () => {
    expect(argumentNames('{name} has {count, plural, one {# {thing}} other {# {thing}s}}')).toEqual(
      ['count', 'name', 'thing'],
    );
    expect(argumentNames('No places.')).toEqual([]);
  });

  test('isWellFormed: plain text always; ICU only when it parses', () => {
    expect(isWellFormed('Hi {name}')).toBe(true);
    expect(isWellFormed(MEMBERS)).toBe(true);
    expect(isWellFormed('{count, plural, one {# x}')).toBe(false);
  });
});

describe('P-1331: formatCharged (TRX-030, GAP-STD15-02)', () => {
  test('US dollars in the brand format; other codes by their ISO 4217 exponent, then the code', () => {
    expect([
      formatCharged(975, 'USD'),
      formatCharged(975, 'usd'),
      formatCharged(1_500_000, 'NGN'),
      formatCharged(5, 'NGN'),
      formatCharged(500, 'JPY'),
      formatCharged(12_345, 'KWD'),
      formatCharged(-250, 'EUR'),
      formatCharged(0, 'GHS'),
    ]).toEqual([
      '$9.75',
      '$9.75',
      '15,000.00 NGN',
      '0.05 NGN',
      '500 JPY',
      '12.345 KWD',
      '-2.50 EUR',
      '0.00 GHS',
    ]);
  });

  test('P-1373: the whole part grouped with commas, then the code', () => {
    expect([
      formatCharged(100_000_000, 'NGN'),
      formatCharged(-1_500_000, 'NGN'),
      formatCharged(1_200, 'JPY'),
      formatCharged(1_234_567, 'JPY'),
      formatCharged(1_234_567, 'KWD'),
      formatCharged(99_999, 'NGN'),
      formatCharged(100_000, 'USD'),
    ]).toEqual([
      '1,000,000.00 NGN',
      '-15,000.00 NGN',
      '1,200 JPY',
      '1,234,567 JPY',
      '1,234.567 KWD',
      '999.99 NGN',
      '$1,000.00',
    ]);
  });

  test('null when the amount or code is missing, not whole, not three letters or not a currency', () => {
    expect([
      formatCharged(null, 'NGN'),
      formatCharged(100, null),
      formatCharged(1.5, 'NGN'),
      formatCharged(100, 'USDT'),
      formatCharged(100, 'XYZ'),
      formatCharged(100, 'NG'),
    ]).toEqual([null, null, null, null, null, null]);
  });
});

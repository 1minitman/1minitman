import { describe, expect, test } from 'bun:test';
import { DEFAULT_TIME_ZONE, formatMediumDate, formattingLocale, formatUsd, LOCALES } from './index';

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
});

import { describe, expect, test } from 'bun:test';
import { formatUsd as usd } from '@1minitman/i18n';
import { graceDayOf, parseGraceDays, reminderDayOf } from './grace';
import { BACKOFF_KEY, MAX_ATTEMPTS_KEY, parseRetrySetting } from './webhooks-retry';

// MOD-10-WRK-01 (P-0521): the pure parts of the three jobs. The SQL is proved in
// billing-jobs.integration.test.ts.

describe('billing.grace days', () => {
  const ends = new Date('2027-03-08T00:00:00Z');
  test('day 1 is the first 24 hours of grace; day 8 begins at its end', () => {
    expect(graceDayOf(ends, 7, new Date('2027-03-01T00:00:00Z'))).toBe(1);
    expect(graceDayOf(ends, 7, new Date('2027-03-01T23:59:59Z'))).toBe(1);
    expect(graceDayOf(ends, 7, new Date('2027-03-04T00:00:00Z'))).toBe(4);
    expect(graceDayOf(ends, 7, new Date('2027-03-08T00:00:00Z'))).toBe(8);
  });
  test('the reminder due is the latest of days 1, 4 and 6 reached', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(reminderDayOf)).toEqual([null, 1, 1, 1, 4, 4, 6, 6]);
  });
  test('billing.grace_days is a whole number from 1 to 30', () => {
    expect(parseGraceDays(7)).toBe(7);
    for (const bad of [0, 31, 1.5, '7', null]) expect(() => parseGraceDays(bad)).toThrow();
  });
});

describe('webhooks.retry settings', () => {
  test('the bounds: attempts 1 to 10, backoff 10 to 3600 seconds', () => {
    expect(parseRetrySetting(MAX_ATTEMPTS_KEY, 5)).toBe(5);
    expect(parseRetrySetting(BACKOFF_KEY, 60)).toBe(60);
    for (const bad of [0, 11, 2.5, '5'])
      expect(() => parseRetrySetting(MAX_ATTEMPTS_KEY, bad)).toThrow();
    for (const bad of [9, 3601]) expect(() => parseRetrySetting(BACKOFF_KEY, bad)).toThrow();
  });
});

test('N16 shows the price in US dollars', () => {
  expect(usd(250)).toBe('$2.50');
  expect(usd(975)).toBe('$9.75');
});

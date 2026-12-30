import { describe, expect, test } from 'bun:test';
import {
  nextOneTwoFive,
  percentile,
  suggestThreshold,
  summarise,
  windowsBetween,
} from './detect-baseline';

// The baseline's arithmetic (P-1268, TRX-1042).

describe('detect baseline arithmetic', () => {
  test('percentile is the nearest rank; none is 0', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(values, 0.5)).toBe(5);
    expect(percentile(values, 0.95)).toBe(10);
    expect(percentile([4], 0.99)).toBe(4);
    expect(percentile([], 0.5)).toBe(0);
  });

  test('the suggestion is the next 1-2-5 number at or above twice the maximum, at least 5', () => {
    expect([1, 2, 3, 5, 7, 11, 50, 51, 999].map(nextOneTwoFive)).toEqual([
      1, 2, 5, 5, 10, 20, 50, 100, 1000,
    ]);
    expect(suggestThreshold(0)).toBeNull();
    expect(suggestThreshold(1)).toBe(5);
    expect(suggestThreshold(7)).toBe(20);
    expect(suggestThreshold(40)).toBe(100);
  });

  test('windows are aligned as the job aligns them and cover the period', () => {
    const from = new Date('2026-12-01T10:07:00Z');
    const to = new Date('2026-12-01T11:00:00Z');
    const windows = windowsBetween(from, to, 15);
    expect(windows.map((w) => w.start.toISOString())).toEqual([
      '2026-12-01T10:00:00.000Z',
      '2026-12-01T10:15:00.000Z',
      '2026-12-01T10:30:00.000Z',
      '2026-12-01T10:45:00.000Z',
    ]);
    expect(windows.at(-1)!.end.toISOString()).toBe('2026-12-01T11:00:00.000Z');
  });

  test('summarise counts active windows, pairs and firings per candidate', () => {
    const summary = summarise(
      [
        { window: 0, value: 3 },
        { window: 0, value: 12 },
        { window: 4, value: 6 },
      ],
      10,
      [5, 10, 20],
    );
    expect(summary).toMatchObject({ windows: 10, active_windows: 2, samples: 3, max: 12, p50: 6 });
    expect(summary.would_fire).toEqual([
      { threshold: 5, pairs: 2, windows: 2 },
      { threshold: 10, pairs: 1, windows: 1 },
      { threshold: 20, pairs: 0, windows: 0 },
    ]);
    expect(summary.suggested_threshold).toBe(50);
    expect(summary).not.toHaveProperty('most_per_account_max');
  });
});

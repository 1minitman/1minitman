import { describe, expect, test } from 'vitest';
import {
  datesBackwards,
  feedbackQuery,
  feedbackSearch,
  isFiltered,
  overallAverage,
  scopedCountries,
  weekBars,
} from './feedback';

describe('the URL (P-0744)', () => {
  test('keeps valid filters, trimmed; drops the rest', () => {
    expect(
      feedbackSearch({
        rating: '2',
        screen: ' D1 ',
        platform: 'android',
        version: '1.4.0',
        from: '2026-12-01',
        to: '2026-12-21',
      }),
    ).toEqual({
      rating: 2,
      screen: 'D1',
      platform: 'android',
      version: '1.4.0',
      from: '2026-12-01',
      to: '2026-12-21',
    });
    expect(
      feedbackSearch({ rating: 6, screen: '  ', platform: 'desktop', from: '2026-13-40', to: 'x' }),
    ).toEqual({});
    expect(isFiltered({})).toBe(false);
    expect(isFiltered({ rating: 1 })).toBe(true);
  });

  test('a to day before the from day is caught', () => {
    expect(datesBackwards({ from: '2026-12-10', to: '2026-12-09' })).toBe(true);
    expect(datesBackwards({ from: '2026-12-10', to: '2026-12-10' })).toBe(false);
  });
});

describe('the query', () => {
  test('from at the start of its day; to the start of the next (so the last day is whole)', () => {
    expect(feedbackQuery({ from: '2026-12-01', to: '2026-12-31', rating: 5 }, 'c1')).toEqual({
      rating: 5,
      from: '2026-12-01T00:00:00Z',
      to: '2027-01-01T00:00:00Z',
      cursor: 'c1',
    });
    expect(feedbackQuery({})).toEqual({});
  });
});

describe('scope and weeks', () => {
  test('global sees all; otherwise the countries support.tickets covers', () => {
    expect(
      scopedCountries([{ key: 'support.tickets', scopes: [{ kind: 'global', value: null }] }]),
    ).toBeNull();
    expect(
      scopedCountries([
        {
          key: 'support.tickets',
          scopes: [
            { kind: 'country', value: 'NG' },
            { kind: 'country', value: 'GH' },
            { kind: 'country', value: 'NG' },
          ],
        },
        { key: 'users.read', scopes: [{ kind: 'global', value: null }] },
      ]),
    ).toEqual(['GH', 'NG']);
  });

  test('bars against the busiest week; the average weighted by count', () => {
    const weeks = [
      { week: '2026-W50', week_start: '2026-12-07', count: 10, average_rating: 4 },
      { week: '2026-W51', week_start: '2026-12-14', count: 30, average_rating: 3 },
    ];
    expect(weekBars(weeks).map((week) => week.share)).toEqual([33, 100]);
    expect(overallAverage(weeks)).toBe(3.25);
    expect(overallAverage([])).toBeNull();
    expect(weekBars([])).toEqual([]);
  });
});

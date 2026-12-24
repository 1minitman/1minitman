import { describe, expect, it } from 'vitest';
import {
  breakdown,
  bucketOf,
  buckets,
  change,
  countriesOf,
  filterRows,
  planOf,
  previousRange,
  reportSearch,
  searchParams,
  series,
  spanDays,
  totals,
  type RevenueRow,
} from './revenue-report';

// P-0889: what A23 says from the daily revenue rows, and nothing it cannot (GAP-MOD10-114).

const today = new Date('2026-12-24T10:00:00Z');
const row = (over: Partial<RevenueRow>): RevenueRow => ({
  day: '2026-12-20',
  provider: 'flutterwave',
  product: 'gold_monthly',
  country: 'NG',
  paid_count: 1,
  gross_usd_cents: 975,
  refunds_usd_cents: 0,
  ...over,
});

describe('reportSearch', () => {
  it('defaults to the last 30 days, by day, summary, production only', () => {
    expect(reportSearch({}, today)).toEqual({
      from: '2026-11-25',
      to: '2026-12-24',
      interval: 'day',
      provider: undefined,
      plan: undefined,
      country: undefined,
      sandbox: false,
      tab: 'summary',
    });
  });

  it('keeps a valid search from the URL', () => {
    expect(
      reportSearch(
        {
          from: '2026-01-01',
          to: '2026-06-30',
          interval: 'month',
          provider: 'app_store',
          plan: 'gold',
          country: 'gh',
          sandbox: 'true',
          tab: 'plans',
        },
        today,
      ),
    ).toEqual({
      from: '2026-01-01',
      to: '2026-06-30',
      interval: 'month',
      provider: 'app_store',
      plan: 'gold',
      country: 'GH',
      sandbox: true,
      tab: 'plans',
    });
  });

  it('a backwards, future, impossible or too long range falls back to the default', () => {
    for (const range of [
      { from: '2026-12-10', to: '2026-12-01' },
      { from: '2026-12-01', to: '2026-12-31' },
      { from: '2026-02-30', to: '2026-03-01' },
      { from: '2025-01-01', to: '2026-12-01' },
      { from: 'yesterday', to: '2026-12-01' },
    ]) {
      expect(reportSearch(range, today)).toMatchObject({ from: '2026-11-25', to: '2026-12-24' });
    }
    // 366 days is the API's most: kept; 367 falls back to the last 30 (review of PR 905).
    expect(reportSearch({ from: '2025-12-24', to: '2026-12-24' }, today)).toMatchObject({
      from: '2025-12-24',
      to: '2026-12-24',
    });
    expect(reportSearch({ from: '2025-12-23', to: '2026-12-24' }, today)).toMatchObject({
      from: '2026-11-25',
      to: '2026-12-24',
    });
  });

  it('unknown values fall back; a country must be two letters', () => {
    expect(
      reportSearch(
        { interval: 'year', provider: 'paypal', plan: 'platinum', country: 'NGA', tab: 'ltv' },
        today,
      ),
    ).toMatchObject({
      interval: 'day',
      provider: undefined,
      plan: undefined,
      country: undefined,
      tab: 'summary',
    });
  });

  it('the URL leaves the defaults out', () => {
    // The default range is left out too, so the page's address stays clean.
    expect(searchParams(reportSearch({}, today), today)).toEqual({});
    expect(
      searchParams(reportSearch({ from: '2026-12-01', to: '2026-12-10' }, today), today),
    ).toEqual({
      from: '2026-12-01',
      to: '2026-12-10',
    });
    expect(
      searchParams(
        { ...reportSearch({}, today), sandbox: true, tab: 'refunds', plan: 'premium' },
        today,
      ),
    ).toEqual({
      plan: 'premium',
      sandbox: true,
      tab: 'refunds',
    });
  });
});

describe('ranges and buckets', () => {
  it('counts both ends; the previous period is the same length just before', () => {
    expect(spanDays('2026-12-01', '2026-12-30')).toBe(30);
    expect(previousRange('2026-12-01', '2026-12-30')).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
    });
    expect(previousRange('2026-03-01', '2026-03-01')).toEqual({
      from: '2026-02-28',
      to: '2026-02-28',
    });
  });

  it('a week starts on Monday, a month on the 1st', () => {
    // 24 Dec 2026 is a Thursday; 21 Dec the Monday.
    expect(bucketOf('2026-12-24', 'week')).toBe('2026-12-21');
    expect(bucketOf('2026-12-21', 'week')).toBe('2026-12-21');
    expect(bucketOf('2026-12-27', 'week')).toBe('2026-12-21');
    expect(bucketOf('2026-12-24', 'month')).toBe('2026-12-01');
    expect(bucketOf('2026-12-24', 'day')).toBe('2026-12-24');
    expect(buckets('2026-11-28', '2026-12-08', 'week')).toEqual([
      '2026-11-23',
      '2026-11-30',
      '2026-12-07',
    ]);
    expect(buckets('2026-10-15', '2026-12-02', 'month')).toEqual([
      '2026-10-01',
      '2026-11-01',
      '2026-12-01',
    ]);
  });

  it('a series has every bucket, quiet ones as 0, and leaves out rows outside the range', () => {
    const rows = [
      row({ day: '2026-12-01', gross_usd_cents: 250 }),
      row({ day: '2026-12-01', gross_usd_cents: 975 }),
      row({ day: '2026-12-03', gross_usd_cents: 100 }),
      row({ day: '2026-11-30', gross_usd_cents: 9_999 }),
    ];
    expect(
      series(
        rows,
        { from: '2026-12-01', to: '2026-12-03', interval: 'day' },
        (r) => r.gross_usd_cents,
      ),
    ).toEqual({ categories: ['2026-12-01', '2026-12-02', '2026-12-03'], values: [1225, 0, 100] });
  });
});

describe('totals, filters and breakdowns', () => {
  const rows = [
    row({ product: 'gold_monthly', gross_usd_cents: 975, paid_count: 1, refunds_usd_cents: 975 }),
    row({
      product: 'premium_monthly',
      provider: 'app_store',
      country: 'GH',
      gross_usd_cents: 500,
      paid_count: 2,
    }),
    row({
      product: 'black_badge',
      provider: 'google_play',
      country: 'ZZ',
      gross_usd_cents: 300,
      paid_count: 3,
    }),
  ];

  it('net is gross less refunds and chargebacks, before fees', () => {
    expect(totals(rows)).toEqual({ gross: 1775, refunds: 975, net: 800, paid: 6 });
    expect(totals([])).toEqual({ gross: 0, refunds: 0, net: 0, paid: 0 });
  });

  it('plans from the product codes (baseline 0001); an unknown code is itself', () => {
    expect(['premium_monthly', 'gold_monthly', 'black_badge', 'gold_yearly'].map(planOf)).toEqual([
      'premium',
      'gold',
      'black_badge',
      'gold_yearly',
    ]);
  });

  it('filters by provider, plan and country together', () => {
    expect(filterRows(rows, { plan: 'black_badge' }).map((r) => r.product)).toEqual([
      'black_badge',
    ]);
    expect(filterRows(rows, { provider: 'app_store' }).map((r) => r.product)).toEqual([
      'premium_monthly',
    ]);
    expect(filterRows(rows, { country: 'NG', plan: 'gold' })).toHaveLength(1);
    expect(filterRows(rows, { country: 'NG', plan: 'premium' })).toHaveLength(0);
    expect(filterRows(rows, {})).toHaveLength(3);
  });

  it('a breakdown is largest gross first, ties by name', () => {
    expect(breakdown(rows, (r) => planOf(r.product)).map((g) => [g.name, g.gross, g.net])).toEqual([
      ['gold', 975, 0],
      ['premium', 500, 500],
      ['black_badge', 300, 300],
    ]);
    expect(
      breakdown([row({ country: 'GH' }), row({ country: 'BJ' })], (r) => r.country).map(
        (g) => g.name,
      ),
    ).toEqual(['BJ', 'GH']);
  });

  it('the countries the rows carry, sorted', () => {
    expect(countriesOf(rows)).toEqual(['GH', 'NG', 'ZZ']);
  });

  it('a change in whole percent; none when there was nothing before', () => {
    expect(change(150, 100)).toBe(50);
    expect(change(50, 100)).toBe(-50);
    expect(change(100, 0)).toBeNull();
    expect(change(0, 0)).toBeNull();
  });
});

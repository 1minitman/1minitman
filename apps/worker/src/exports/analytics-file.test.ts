import { describe, expect, test } from 'bun:test';
import { planOf } from '../jobs/exports-admin-build';
import {
  ANALYTICS_KIND,
  ANALYTICS_MODULE,
  analyticsExportKey,
  flattenResult,
} from './analytics-file';

// MOD-18-API-05b (P-0965): the A34 plan and the row walk, without a database. The file itself is
// proven in analytics-file.integration.test.ts.

describe('planOf: the analytics plan (P-0965)', () => {
  const filters = {
    tab: 'safety',
    query: { from: '2026-12-01', to: '2026-12-07', country: 'NG' },
    scopes: [{ kind: 'country', value: 'NG' }],
  };
  const claim = (values: Record<string, unknown>) =>
    ({
      id: 'e1',
      module: ANALYTICS_MODULE,
      kind: ANALYTICS_KIND,
      format: 'csv',
      filters,
      ...values,
    }) as never;

  test('an A34 claim plans the tab with its filters and the kept scopes', () => {
    expect(planOf(claim({}))).toEqual({ kind: 'analytics', ...filters } as never);
    expect(analyticsExportKey('e1')).toBe('analytics/e1.csv');
  });

  test('another format, a tab or field it does not know, or no scopes, is refused', () => {
    expect(() => planOf(claim({ format: 'xlsx' }))).toThrow('format');
    expect(() => planOf(claim({ filters: { ...filters, tab: 'members' } }))).toThrow('filters');
    expect(() =>
      planOf(claim({ filters: { ...filters, query: { ...filters.query, user_id: 'x' } } })),
    ).toThrow('filters');
    expect(() => planOf(claim({ filters: { ...filters, scopes: [] } }))).toThrow('filters');
    expect(() => planOf(claim({ filters: { ...filters, scopes: [{ kind: 'all' }] } }))).toThrow(
      'filters',
    );
  });
});

describe('flattenResult: one row per metric, rule 12 kept (P-0965)', () => {
  test('a member cell under 10 writes <10 and no figure; a rate over them too; a withheld total is an empty cell', () => {
    expect(
      flattenResult('markets', {
        rows: [
          {
            country: 'NG',
            signups: { value: 20, suppressed: false },
            matches: 7,
            reportsPer1000Active: {
              numerator: 13,
              denominator: 15,
              rate: 866.6667,
              suppressed: false,
            },
          },
          {
            country: 'GH',
            signups: { value: null, suppressed: true },
            matches: 1,
            reportsPer1000Active: {
              numerator: null,
              denominator: null,
              rate: null,
              suppressed: true,
            },
          },
        ],
        total: { signups: null, matches: 8 },
      }),
    ).toEqual([
      {
        tab: 'markets',
        segment: 'NG',
        metric: 'rows.signups',
        value: '20',
        numerator: '',
        denominator: '',
      },
      {
        tab: 'markets',
        segment: 'NG',
        metric: 'rows.matches',
        value: '7',
        numerator: '',
        denominator: '',
      },
      {
        tab: 'markets',
        segment: 'NG',
        metric: 'rows.reportsPer1000Active',
        value: '866.6667',
        numerator: '13',
        denominator: '15',
      },
      {
        tab: 'markets',
        segment: 'GH',
        metric: 'rows.signups',
        value: '<10',
        numerator: '',
        denominator: '',
      },
      {
        tab: 'markets',
        segment: 'GH',
        metric: 'rows.matches',
        value: '1',
        numerator: '',
        denominator: '',
      },
      {
        tab: 'markets',
        segment: 'GH',
        metric: 'rows.reportsPer1000Active',
        value: '<10',
        numerator: '',
        denominator: '',
      },
      {
        tab: 'markets',
        segment: '',
        metric: 'total.signups',
        value: '',
        numerator: '',
        denominator: '',
      },
      {
        tab: 'markets',
        segment: '',
        metric: 'total.matches',
        value: '8',
        numerator: '',
        denominator: '',
      },
    ]);
  });

  test('nested arrays label their rows by cohort, step or period', () => {
    expect(
      flattenResult('retention', [
        {
          cohort: '2026-11-30',
          size: { value: 12, suppressed: false },
          periods: [{ n: 0, active: { value: 12, suppressed: false }, share: 1 }],
        },
      ]).map((r) => [r.segment, r.metric, r.value]),
    ).toEqual([
      ['2026-11-30', 'size', '12'],
      ['2026-11-30 / period 0', 'periods.active', '12'],
      ['2026-11-30 / period 0', 'periods.share', '1'],
    ]);
  });

  test('a list of plain values is written item by item', () => {
    expect(
      flattenResult('x', { tags: ['a', 'b'] }).map((r) => [r.segment, r.metric, r.value]),
    ).toEqual([
      ['0', 'tags', 'a'],
      ['1', 'tags', 'b'],
    ]);
  });
});

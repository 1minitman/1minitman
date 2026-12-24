import { describe, expect, test } from 'bun:test';
import { parseInstallsCsv } from './installs-csv';

// The A34 installs CSV (P-0980): the parser's own rules, line by line; the database's side (the
// catalogue's countries, the store's rows, all or none) is reports.integration.test.ts's.
const HEADER = 'day,platform,country,installs,campaign';
const parse = (lines: string[], max = 10) => parseInstallsCsv([HEADER, ...lines].join('\r\n'), max);
const paths = (result: ReturnType<typeof parse>) =>
  result.ok ? [] : result.errors.map((e) => `${e.path} ${e.code}`);

describe('the installs CSV', () => {
  test('a clean file: trimmed, quoted fields, an empty campaign, a byte-order mark', () => {
    const result = parseInstallsCsv(
      `\uFEFF${HEADER}\n 2026-12-01 ,ios, NG ,"12",\n2026-12-01,android,NG,0,"web, dec"\n`,
      10,
    );
    expect(result).toEqual({
      ok: true,
      rows: [
        { line: 2, day: '2026-12-01', platform: 'ios', country: 'NG', installs: 12, campaign: '' },
        {
          line: 3,
          day: '2026-12-01',
          platform: 'android',
          country: 'NG',
          installs: 0,
          campaign: 'web, dec',
        },
      ],
    });
  });

  test('each rule refuses its line, never echoing the cell', () => {
    const result = parse([
      '2026-12-01,ios,NG',
      ',ios,NG,1,',
      '2026-12-01,ios,NG,,',
      '2026-12-01,ios,NG,2147483648,',
      `2026-12-01,ios,NG,1,${'c'.repeat(201)}`,
      // A leading tab is trimmed away before the guard, so this line is a clean row.
      '\t2026-12-01,ios,NG,1,',
      '+2026-12-01,ios,NG,1,',
      '@x,ios,NG,1,',
    ]);
    expect(paths(result)).toEqual([
      'csv.line.2.row invalid_format',
      'csv.line.3.day required',
      'csv.line.4.installs required',
      'csv.line.5.installs invalid_format',
      'csv.line.6.campaign out_of_range',
      'csv.line.8.day not_allowed',
      'csv.line.9.day not_allowed',
    ]);
    expect(JSON.stringify(result)).not.toContain('ccccc');
  });

  test('the file: more rows than the cap, a stray quote, at most 100 errors', () => {
    expect(paths(parse(['2026-12-01,ios,NG,1,', '2026-12-02,ios,NG,1,'], 1))).toEqual([
      'csv out_of_range',
    ]);
    expect(paths(parseInstallsCsv(`${HEADER}\n2026-12-01,ios,NG,1,a"b`, 10))).toEqual([
      'csv invalid_format',
    ]);
    const many = parse(
      Array.from({ length: 150 }, () => 'x,ios,NG,1,'),
      500,
    );
    expect(many.ok ? 0 : many.errors.length).toBe(100);
  });
});

describe('the row cap setting', () => {
  test('analytics.installs_import_max_rows when a whole number in 1..50000; else the seed', async () => {
    const { installsMaxRowsOf } = await import('../infrastructure/installs-store');
    expect(installsMaxRowsOf(2)).toBe(2);
    expect(installsMaxRowsOf(50_000)).toBe(50_000);
    for (const bad of [0, 50_001, 2.5, '7', null, undefined]) {
      expect(installsMaxRowsOf(bad)).toBe(5000);
    }
  });
});

import { describe, expect, test } from 'bun:test';
import { parsePayoutsCsv, PAYOUT_CSV_COLUMNS, splitCsv } from './domain/payouts-csv';
import { maxRowsOf } from './infrastructure/payouts';

// P-0876 (TRX-651; GAP-MOD10-04): the canonical payouts CSV, parsed strictly (coordinator,
// 23 Dec 2026): trimmed fields, RFC 4180 quotes, no formulas, ISO dates, whole cents.

const HEADER = PAYOUT_CSV_COLUMNS.join(',');
const line = (over: Partial<Record<(typeof PAYOUT_CSV_COLUMNS)[number], string>> = {}) =>
  PAYOUT_CSV_COLUMNS.map(
    (column) =>
      over[column] ??
      {
        provider_payout_id: 'PO-1',
        amount_usd_cents: '125000',
        fees_usd_cents: '1875',
        currency: 'NGN',
        amount_minor: '190000000',
        period_from: '2026-12-01',
        period_to: '2026-12-07',
        arrival_date: '2026-12-09',
        status: 'paid',
      }[column],
  ).join(',');
const csv = (...lines: string[]) => [HEADER, ...lines].join('\n');
const errorsOf = (text: string, max = 5000) => {
  const parsed = parsePayoutsCsv(text, max);
  return parsed.ok ? [] : parsed.errors.map((e) => `${e.path}:${e.code}`);
};

describe('the payouts CSV', () => {
  test('a valid file: trimmed fields, optional columns empty, CRLF, a BOM and a trailing newline', () => {
    const parsed = parsePayoutsCsv(
      `\uFEFF${HEADER}\r\n${line({ provider_payout_id: ' PO-1 ' })}\r\n${line({
        provider_payout_id: 'PO-2',
        fees_usd_cents: '',
        amount_minor: '',
        arrival_date: '',
        status: 'in_transit',
      })}\r\n`,
      5000,
    );
    expect(parsed).toEqual({
      ok: true,
      rows: [
        {
          line: 2,
          providerPayoutId: 'PO-1',
          amountUsdCents: 125000,
          feesUsdCents: 1875,
          currency: 'NGN',
          amountMinor: 190000000,
          periodFrom: '2026-12-01',
          periodTo: '2026-12-07',
          arrivalDate: '2026-12-09',
          status: 'paid',
        },
        {
          line: 3,
          providerPayoutId: 'PO-2',
          amountUsdCents: 125000,
          feesUsdCents: null,
          currency: 'NGN',
          amountMinor: null,
          periodFrom: '2026-12-01',
          periodTo: '2026-12-07',
          arrivalDate: null,
          status: 'in_transit',
        },
      ],
    });
  });

  test('RFC 4180 quotes: a comma and a doubled quote inside; a stray or open quote is malformed', () => {
    expect(splitCsv('a,"b,c","d""e"\n')).toEqual([['a', 'b,c', 'd"e']]);
    expect(splitCsv('a,b"c\n')).toBeNull();
    expect(splitCsv('a,"b\n')).toBeNull();
    expect(splitCsv('a,"b"c\n')).toBeNull();
    expect(errorsOf(`${HEADER}\na,"b`)).toEqual(['csv:invalid_format']);
    // A quote that opens mid-field (it would otherwise read PO-"1" as 1), and anything after a
    // closing quote, make the file malformed (review of #871).
    expect(splitCsv('PO-"1",x\n')).toBeNull();
    expect(errorsOf(csv(line({ provider_payout_id: 'PO-"1"' })))).toEqual(['csv:invalid_format']);
    expect(errorsOf(csv(line({ amount_usd_cents: '10"0' })))).toEqual(['csv:invalid_format']);
    expect(errorsOf(csv(line({ provider_payout_id: '"P1"x' })))).toEqual(['csv:invalid_format']);
  });

  test('the header must be the columns exactly, in order; no rows, or too many, is refused whole', () => {
    expect(errorsOf(`amount_usd_cents,provider_payout_id\n${line()}`)).toEqual([
      'csv.header:invalid_format',
    ]);
    expect(errorsOf(HEADER)).toEqual(['csv:required']);
    expect(errorsOf(csv(line(), line({ provider_payout_id: 'PO-2' })), 1)).toEqual([
      'csv:out_of_range',
    ]);
  });

  test('a formula is never a value: =, +, -, @, and one behind a tab (trimmed away first)', () => {
    expect(
      errorsOf(
        csv(
          line({ provider_payout_id: '=1+1' }),
          line({ provider_payout_id: 'PO-3', amount_usd_cents: '+1' }),
          line({ provider_payout_id: 'PO-4', fees_usd_cents: '-5' }),
          line({ provider_payout_id: 'PO-5', currency: '@NGN' }),
          line({ provider_payout_id: '"\t=SUM(A1)"' }),
        ),
      ),
    ).toEqual([
      'csv.line.2.provider_payout_id:not_allowed',
      'csv.line.3.amount_usd_cents:not_allowed',
      'csv.line.4.fees_usd_cents:not_allowed',
      'csv.line.5.currency:not_allowed',
      'csv.line.6.provider_payout_id:not_allowed',
    ]);
  });

  test('every field rule, by line and column; every error is answered, not only the first', () => {
    expect(
      errorsOf(
        csv(
          line({ provider_payout_id: '' }),
          line({ provider_payout_id: 'PO-2', amount_usd_cents: '12.5' }),
          line({ provider_payout_id: 'PO-3', currency: 'ngn' }),
          line({ provider_payout_id: 'PO-4', period_from: '01/12/2026' }),
          line({ provider_payout_id: 'PO-5', period_to: '2026-02-30' }),
          line({ provider_payout_id: 'PO-6', period_from: '2026-12-08' }),
          line({ provider_payout_id: 'PO-7', status: 'settled' }),
          line({ provider_payout_id: 'PO-2' }),
          'PO-9,1',
          line({ provider_payout_id: 'x'.repeat(201) }),
        ),
      ),
    ).toEqual([
      'csv.line.2.provider_payout_id:required',
      'csv.line.3.amount_usd_cents:invalid_format',
      'csv.line.4.currency:invalid_format',
      'csv.line.5.period_from:invalid_format',
      'csv.line.6.period_to:invalid_format',
      'csv.line.7.period_to:out_of_range',
      'csv.line.8.status:not_allowed',
      'csv.line.9.provider_payout_id:not_allowed',
      'csv.line.10.row:invalid_format',
      'csv.line.11.provider_payout_id:too_long',
    ]);
  });

  test('at most 100 errors are answered', () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      line({ provider_payout_id: `PO-${i}`, status: '' }),
    );
    expect(errorsOf(csv(...many))).toHaveLength(100);
  });

  test('billing.payouts_import_max_rows: a whole number in 1..50000, else the seed 5000', () => {
    expect([
      maxRowsOf(10),
      maxRowsOf(0),
      maxRowsOf(60000),
      maxRowsOf('10'),
      maxRowsOf(null),
    ]).toEqual([10, 5000, 5000, 5000, 5000]);
  });
});

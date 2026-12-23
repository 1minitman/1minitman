// A23 payouts import (P-0876; TRX-651; TRX-077): the canonical CSV, parsed strictly (coordinator,
// 23 Dec 2026). The columns are `payouts`' own, in this order, after a header naming them:
// provider_payout_id, amount_usd_cents, fees_usd_cents, currency, amount_minor, period_from,
// period_to, arrival_date, status. Fields are trimmed; double quotes follow RFC 4180; a field that
// a spreadsheet would run as a formula (starting `=`, `+`, `-`, `@`, a tab or a carriage return)
// is refused; dates are ISO `YYYY-MM-DD` only; amounts are whole cents, not negative. Every row is
// checked before anything is written. The providers' own report layouts are GAP-MOD10-105.

export const PAYOUT_CSV_COLUMNS = [
  'provider_payout_id',
  'amount_usd_cents',
  'fees_usd_cents',
  'currency',
  'amount_minor',
  'period_from',
  'period_to',
  'arrival_date',
  'status',
] as const;

/** `payouts.status` [SQL]. */
export const PAYOUT_STATUSES = ['pending', 'in_transit', 'paid', 'failed', 'cancelled'] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

/** One payout row as the file gives it. */
export interface PayoutCsvRow {
  /** The row's line in the file (the header is line 1), for errors. */
  line: number;
  providerPayoutId: string;
  amountUsdCents: number;
  feesUsdCents: number | null;
  currency: string;
  amountMinor: number | null;
  periodFrom: string;
  periodTo: string;
  arrivalDate: string | null;
  status: PayoutStatus;
}

export interface PayoutCsvError {
  path: string;
  code: 'required' | 'invalid_format' | 'out_of_range' | 'not_allowed' | 'too_long';
  message: string;
}

/** At most this many errors are answered; the first ones are enough to fix a file. */
export const MAX_CSV_ERRORS = 100;
/** `provider_payout_id` length: generous for every provider's id, short enough to show. */
const ID_MAX = 200;
/** Above this a bigint amount would not survive JSON; no payout is that large. */
const AMOUNT_MAX = Number.MAX_SAFE_INTEGER;

/** Splits the text into records of fields (RFC 4180 quotes; CRLF or LF); null when malformed. */
export const splitCsv = (text: string): string[][] | null => {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quoted) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') {
      // A quote opens only a field (after spaces at most); anywhere else the file is malformed.
      if (field.trim() !== '' || wasQuoted) return null;
      quoted = true;
      wasQuoted = true;
      field = '';
    } else if (ch === ',') {
      record.push(field);
      field = '';
      wasQuoted = false;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
      wasQuoted = false;
    } else {
      if (wasQuoted && ch.trim() !== '') return null;
      field += ch;
    }
  }
  if (quoted) return null;
  if (field !== '' || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  // Blank lines (a trailing newline among them) are not rows.
  return records.filter((r) => !(r.length === 1 && r[0]!.trim() === ''));
};

const FORMULA = /^[=+\-@\t\r]/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
const WHOLE = /^\d+$/;

const isRealDate = (value: string) => {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

/**
 * The file's rows, or its errors (all of them up to {@link MAX_CSV_ERRORS}). `maxRows` is
 * `billing.payouts_import_max_rows`.
 */
export const parsePayoutsCsv = (
  text: string,
  maxRows: number,
): { ok: true; rows: PayoutCsvRow[] } | { ok: false; errors: PayoutCsvError[] } => {
  const records = splitCsv(text);
  if (records === null) {
    return {
      ok: false,
      errors: [
        { path: 'csv', code: 'invalid_format', message: 'Not a valid CSV (a stray or open quote)' },
      ],
    };
  }
  const [header, ...data] = records;
  if (!header || header.map((h) => h.trim()).join(',') !== PAYOUT_CSV_COLUMNS.join(',')) {
    return {
      ok: false,
      errors: [
        {
          path: 'csv.header',
          code: 'invalid_format',
          message: `The first line must be exactly: ${PAYOUT_CSV_COLUMNS.join(',')}`,
        },
      ],
    };
  }
  if (data.length === 0) {
    return { ok: false, errors: [{ path: 'csv', code: 'required', message: 'No payout rows' }] };
  }
  if (data.length > maxRows) {
    return {
      ok: false,
      errors: [
        { path: 'csv', code: 'out_of_range', message: `At most ${maxRows} rows in one file` },
      ],
    };
  }

  const errors: PayoutCsvError[] = [];
  const rows: PayoutCsvRow[] = [];
  const seen = new Set<string>();
  data.forEach((record, index) => {
    const line = index + 2;
    const at = (column: string) => `csv.line.${line}.${column}`;
    const fail = (column: string, code: PayoutCsvError['code'], message: string) =>
      errors.push({ path: at(column), code, message });
    if (record.length !== PAYOUT_CSV_COLUMNS.length) {
      fail(
        'row',
        'invalid_format',
        `${PAYOUT_CSV_COLUMNS.length} fields expected, ${record.length} found`,
      );
      return;
    }
    const value = Object.fromEntries(
      PAYOUT_CSV_COLUMNS.map((column, i) => [column, record[i]!.trim()]),
    ) as Record<(typeof PAYOUT_CSV_COLUMNS)[number], string>;
    const before = errors.length;
    for (const column of PAYOUT_CSV_COLUMNS) {
      if (FORMULA.test(value[column])) fail(column, 'not_allowed', 'A formula is not a value');
    }
    if (errors.length > before) return;

    const amount = (
      column: 'amount_usd_cents' | 'fees_usd_cents' | 'amount_minor',
      need: boolean,
    ) => {
      const raw = value[column];
      if (raw === '') {
        if (need) fail(column, 'required', 'Required');
        return null;
      }
      if (!WHOLE.test(raw) || Number(raw) > AMOUNT_MAX) {
        fail(column, 'invalid_format', 'A whole, non-negative number');
        return null;
      }
      return Number(raw);
    };
    const date = (column: 'period_from' | 'period_to' | 'arrival_date', need: boolean) => {
      const raw = value[column];
      if (raw === '') {
        if (need) fail(column, 'required', 'Required');
        return null;
      }
      if (!isRealDate(raw)) {
        fail(column, 'invalid_format', 'An ISO date, YYYY-MM-DD');
        return null;
      }
      return raw;
    };

    const id = value.provider_payout_id;
    if (id === '') fail('provider_payout_id', 'required', 'Required');
    else if (id.length > ID_MAX)
      fail('provider_payout_id', 'too_long', `At most ${ID_MAX} characters`);
    else if (seen.has(id)) fail('provider_payout_id', 'not_allowed', 'Listed twice in this file');
    seen.add(id);
    const amountUsdCents = amount('amount_usd_cents', true);
    const feesUsdCents = amount('fees_usd_cents', false);
    const amountMinor = amount('amount_minor', false);
    if (!CURRENCY.test(value.currency)) {
      fail(
        'currency',
        value.currency === '' ? 'required' : 'invalid_format',
        'Three capital letters, as ISO 4217',
      );
    }
    const periodFrom = date('period_from', true);
    const periodTo = date('period_to', true);
    const arrivalDate = date('arrival_date', false);
    if (periodFrom && periodTo && periodTo < periodFrom) {
      fail('period_to', 'out_of_range', 'Not before period_from');
    }
    const status = value.status as PayoutStatus;
    if (!(PAYOUT_STATUSES as readonly string[]).includes(status)) {
      fail(
        'status',
        value.status === '' ? 'required' : 'not_allowed',
        `One of ${PAYOUT_STATUSES.join(', ')}`,
      );
    }
    if (errors.length > before) return;
    rows.push({
      line,
      providerPayoutId: id,
      amountUsdCents: amountUsdCents!,
      feesUsdCents,
      currency: value.currency,
      amountMinor,
      periodFrom: periodFrom!,
      periodTo: periodTo!,
      arrivalDate,
      status,
    });
  });
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_CSV_ERRORS) };
  return { ok: true, rows };
};

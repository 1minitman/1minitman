import { INSTALLS_CSV_COLUMNS } from '@1minitman/contracts';
import { CSV_FORMULA, isRealDate, splitCsv } from '../../../platform/csv';

// A34 installs import (MOD-18-API-07, P-0980, TRX-755; coordinator, 24 Dec 2026): the canonical
// CSV `day,platform,country,installs,campaign`, parsed strictly, as A23's payouts import is
// (P-0876). Fields are trimmed; double quotes follow RFC 4180; a field a spreadsheet would run as a
// formula is refused; days are ISO; platform is `ios` or `android`; the country is two capital
// letters (the store checks it against the catalogue); installs are whole and not negative;
// `campaign` may be empty. One row per day, platform, country and campaign. An error names the line
// and column and never echoes the cell. Every row is checked before anything is written.

export type InstallsPlatform = 'ios' | 'android';

export interface InstallsCsvRow {
  /** The row's line in the file (the header is line 1), for errors. */
  line: number;
  day: string;
  platform: InstallsPlatform;
  country: string;
  installs: number;
  campaign: string;
}

export interface InstallsCsvError {
  path: string;
  code: 'required' | 'invalid_format' | 'out_of_range' | 'not_allowed';
  message: string;
}

/** At most this many errors are answered; the first ones are enough to fix a file. */
export const MAX_INSTALLS_CSV_ERRORS = 100;
/** `store_installs_daily.installs` is an `integer`. */
const INSTALLS_MAX = 2_147_483_647;
/** A campaign label, as long as a file name may be. */
const CAMPAIGN_MAX = 200;
const WHOLE = /^\d+$/;
const COUNTRY = /^[A-Z]{2}$/;
const PLATFORMS: readonly string[] = ['ios', 'android'];

export const installsKey = (
  row: Pick<InstallsCsvRow, 'day' | 'platform' | 'country' | 'campaign'>,
) => `${row.day}|${row.platform}|${row.country}|${row.campaign}`;

/**
 * The file's rows, or its errors (up to {@link MAX_INSTALLS_CSV_ERRORS}). `maxRows` is
 * `analytics.installs_import_max_rows`.
 */
export const parseInstallsCsv = (
  text: string,
  maxRows: number,
): { ok: true; rows: InstallsCsvRow[] } | { ok: false; errors: InstallsCsvError[] } => {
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
  if (!header || header.map((h) => h.trim()).join(',') !== INSTALLS_CSV_COLUMNS.join(',')) {
    return {
      ok: false,
      errors: [
        {
          path: 'csv.header',
          code: 'invalid_format',
          message: `The first line must be exactly: ${INSTALLS_CSV_COLUMNS.join(',')}`,
        },
      ],
    };
  }
  if (data.length === 0) {
    return { ok: false, errors: [{ path: 'csv', code: 'required', message: 'No install rows' }] };
  }
  if (data.length > maxRows) {
    return {
      ok: false,
      errors: [
        { path: 'csv', code: 'out_of_range', message: `At most ${maxRows} rows in one file` },
      ],
    };
  }

  const errors: InstallsCsvError[] = [];
  const rows: InstallsCsvRow[] = [];
  const seen = new Map<string, number>();
  data.forEach((record, index) => {
    const line = index + 2;
    const fail = (column: string, code: InstallsCsvError['code'], message: string) =>
      errors.push({ path: `csv.line.${line}.${column}`, code, message });
    if (record.length !== INSTALLS_CSV_COLUMNS.length) {
      fail(
        'row',
        'invalid_format',
        `${INSTALLS_CSV_COLUMNS.length} fields expected, ${record.length} found`,
      );
      return;
    }
    const value = Object.fromEntries(
      INSTALLS_CSV_COLUMNS.map((column, i) => [column, record[i]!.trim()]),
    ) as Record<(typeof INSTALLS_CSV_COLUMNS)[number], string>;
    const before = errors.length;
    // The formula guard on every field, before anything else is read from it.
    for (const column of INSTALLS_CSV_COLUMNS) {
      if (CSV_FORMULA.test(value[column])) fail(column, 'not_allowed', 'A formula is not a value');
    }
    if (errors.length > before) return;

    if (value.day === '') fail('day', 'required', 'Required');
    else if (!isRealDate(value.day)) fail('day', 'invalid_format', 'A real day, YYYY-MM-DD');
    if (!PLATFORMS.includes(value.platform)) {
      fail('platform', 'invalid_format', 'ios or android');
    }
    if (!COUNTRY.test(value.country)) {
      fail('country', 'invalid_format', 'A two-letter country code in capitals');
    }
    if (value.installs === '') fail('installs', 'required', 'Required');
    else if (!WHOLE.test(value.installs) || Number(value.installs) > INSTALLS_MAX) {
      fail('installs', 'invalid_format', 'A whole, non-negative number');
    }
    if (value.campaign.length > CAMPAIGN_MAX) {
      fail('campaign', 'out_of_range', `At most ${CAMPAIGN_MAX} characters`);
    }
    if (errors.length > before) return;

    const row: InstallsCsvRow = {
      line,
      day: value.day,
      platform: value.platform as InstallsPlatform,
      country: value.country,
      installs: Number(value.installs),
      campaign: value.campaign,
    };
    const key = installsKey(row);
    const first = seen.get(key);
    if (first !== undefined) {
      fail('row', 'not_allowed', `The same day, platform, country and campaign as line ${first}`);
      return;
    }
    seen.set(key, line);
    rows.push(row);
  });
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_INSTALLS_CSV_ERRORS) };
  return { ok: true, rows };
};

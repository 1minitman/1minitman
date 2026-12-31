import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// MOD-18 small cells and ranges (plan §4.3 rules 12 and 15; [ADM A34], [ADM §4], [ADM A33]).

/**
 * Rule 12: a cell counting fewer than this many members is shown as "<10", never its value. The
 * default of `analytics.min_cell_size` (P-1001, TRX-777; GAP-MOD18-05), used when the key is unset
 * or unusable.
 */
export const SMALL_CELL = 10;
/** The key's floor (GAP-MOD18-05 "min 5"): a smaller threshold would name people. */
export const MIN_CELL_FLOOR = 5;

/** Rule 15: no analytics read spans more than this many days (both ends counted). */
export const MAX_RANGE_DAYS = 90;

/**
 * A count of members as it may leave a read: its value, or suppressed when it is 1–9 (rule 12).
 * Zero is shown: it names nobody.
 */
export type MemberCell = { value: number; suppressed: false } | { value: null; suppressed: true };

/** A member count at a threshold (`cellRules` gives the key's). */
export const memberCellAt = (count: number, minCell: number): MemberCell =>
  count > 0 && count < minCell
    ? { value: null, suppressed: true }
    : { value: count, suppressed: false };

/** A member count at the coded threshold; one argument, so `counts.map(memberCell)` is safe. */
export const memberCell = (count: number): MemberCell => memberCellAt(count, SMALL_CELL);

export interface DayRange {
  from: string;
  to: string;
}

const DAY_MS = 86_400_000;

/** Midnight UTC of an ISO date, or NaN unless it is a real calendar date (2026-02-30 is not). */
const dayMs = (day: string): number => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? ms : Number.NaN;
};

/**
 * Throws a RangeError unless `range` is two ISO dates, `from` ≤ `to`, at most MAX_RANGE_DAYS days
 * long: bounds every read of the partitioned `analytics_events`, so a plan prunes to the months
 * the range touches.
 */
export const assertRange = (range: DayRange): void => {
  const from = dayMs(range.from);
  const to = dayMs(range.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) {
    throw new RangeError('analytics range: from and to must be ISO dates, from not after to');
  }
  if ((to - from) / DAY_MS + 1 > MAX_RANGE_DAYS) {
    throw new RangeError(`analytics range: at most ${MAX_RANGE_DAYS} days`);
  }
};

/**
 * A rate as it may leave a read (MOD-18-API-04, P-0606; rule 12 as the coordinator ruled it, 16 Dec
 * 2026): suppressed, both parts and the rate, when the members behind the denominator number 1–9,
 * or when the numerator is itself a count of members and is 1–9 (a tiny numerator in a known group
 * names people). A numerator that counts events (reports, blocks) follows the denominator rule
 * only. `rate` is numerator ÷ denominator × `per`, to four decimals; null when the denominator is 0.
 */
export type RateCell =
  | { numerator: number; denominator: number; rate: number | null; suppressed: false }
  | { numerator: null; denominator: null; rate: null; suppressed: true };

export interface RateParts {
  numerator: number;
  denominator: number;
  /** Distinct members behind the denominator. */
  denominatorMembers: number;
  /** Set when the numerator counts members: the same count, checked against rule 12 as well. */
  numeratorMembers?: number;
  /** Scale: 1 for a share, 1000 for "per 1,000". */
  per?: number;
}

const small = (count: number | undefined, minCell: number): boolean =>
  count !== undefined && count > 0 && count < minCell;

/** Four decimals, so a rate reads the same in every response and test. */
export const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

/** A rate at a threshold (`cellRules` gives the key's). */
export const rateCellAt = (parts: RateParts, minCell: number): RateCell => {
  if (small(parts.denominatorMembers, minCell) || small(parts.numeratorMembers, minCell)) {
    return { numerator: null, denominator: null, rate: null, suppressed: true };
  }
  return {
    numerator: parts.numerator,
    denominator: parts.denominator,
    rate:
      parts.denominator === 0
        ? null
        : round4((parts.numerator / parts.denominator) * (parts.per ?? 1)),
    suppressed: false,
  };
};

/** A rate at the coded threshold; one argument, so `parts.map(rateCell)` is safe. */
export const rateCell = (parts: RateParts): RateCell => rateCellAt(parts, SMALL_CELL);

/**
 * Rule 12's second half: a total is not shown where it would reveal a suppressed cell. `total`
 * when no cell of its breakdown is suppressed, else null (withheld).
 */
export const totalUnlessRevealing = <T>(
  cells: readonly { suppressed: boolean }[],
  total: T,
): T | null => (cells.some((cell) => cell.suppressed) ? null : total);

/** The small-cell rules at one threshold: what a read uses for every cell it returns. */
export interface CellRules {
  minCell: number;
  memberCell: (count: number) => MemberCell;
  rateCell: (parts: RateParts) => RateCell;
  /** A count of members that would be suppressed (1 to minCell − 1). */
  isSmall: (count: number) => boolean;
}

export const cellRulesAt = (minCell: number): CellRules => ({
  minCell,
  memberCell: (count) => memberCellAt(count, minCell),
  rateCell: (parts) => rateCellAt(parts, minCell),
  isSmall: (count) => small(count, minCell),
});

/**
 * `analytics.min_cell_size` read in the read's own transaction (P-0999's pattern for db reads), so
 * an admin's change applies to the next read. Unset, not a whole number, or below the floor of 5:
 * the coded 10 (a threshold under 5 is never used, whatever the row says).
 */
export const cellRules = async (tx: Tx): Promise<CellRules> => {
  const [row] = (await tx.execute(sql`
    SELECT value #>> '{}' AS value FROM remote_config
     WHERE key = 'analytics.min_cell_size'`)) as unknown as { value: string | null }[];
  const value = Number(row?.value);
  return cellRulesAt(Number.isInteger(value) && value >= MIN_CELL_FLOOR ? value : SMALL_CELL);
};

/** MOD-18 "MAU window (30 days)": the default of `analytics.mau_window_days` (P-1001, TRX-777). */
export const MAU_WINDOW_DAYS = 30;

/**
 * `analytics.mau_window_days` read in the read's transaction: a whole number of days, 1 to
 * MAX_RANGE_DAYS (the key's bounds); otherwise the coded 30.
 */
export const mauWindowDays = async (tx: Tx): Promise<number> => {
  const [row] = (await tx.execute(sql`
    SELECT value #>> '{}' AS value FROM remote_config
     WHERE key = 'analytics.mau_window_days'`)) as unknown as { value: string | null }[];
  const value = Number(row?.value);
  return Number.isInteger(value) && value >= 1 && value <= MAX_RANGE_DAYS ? value : MAU_WINDOW_DAYS;
};

/** [ADM A34] funnel windows: the default of `analytics.funnel_windows_days` (P-1001, TRX-777). */
export const FUNNEL_WINDOWS_DAYS = [7, 30, 90] as const;
export type FunnelWindow = (typeof FUNNEL_WINDOWS_DAYS)[number];

/**
 * `analytics.funnel_windows_days` read in the read's transaction: the windows a funnel may use. The
 * key narrows the contract's 7, 30 and 90 and never widens them (coordinator, 25 Dec 2026): any
 * other number in it is ignored. Unset, not an array, or nothing left: all three.
 */
export const funnelWindowsDays = async (tx: Tx): Promise<FunnelWindow[]> => {
  const [row] = (await tx.execute(sql`
    SELECT value FROM remote_config
     WHERE key = 'analytics.funnel_windows_days'`)) as unknown as { value: unknown }[];
  const listed = Array.isArray(row?.value) ? (row.value as unknown[]) : [];
  const kept = FUNNEL_WINDOWS_DAYS.filter((days) => listed.includes(days));
  return kept.length > 0 ? kept : [...FUNNEL_WINDOWS_DAYS];
};

/**
 * P-1348 (TRX-1123; GAP-MOD18-05; [ADM A33]): the date ranges the overview offers, in days (1 is
 * Today), as `analytics.overview_ranges_days` lists them: whole days from 1 to 90 (rule 15's
 * bound), each once, in order. A list with none of those reads as the spec's [1, 7, 30, 90].
 */
export const OVERVIEW_RANGES_DAYS = [1, 7, 30, 90] as const;

export const overviewRangesDays = async (tx: Tx): Promise<number[]> => {
  const [row] = (await tx.execute(sql`
    SELECT value FROM remote_config
     WHERE key = 'analytics.overview_ranges_days'`)) as unknown as { value: unknown }[];
  const listed = Array.isArray(row?.value) ? (row.value as unknown[]) : [];
  const kept = [
    ...new Set(
      listed.filter(
        (days): days is number =>
          Number.isInteger(days) && (days as number) >= 1 && (days as number) <= 90,
      ),
    ),
  ].sort((a, b) => a - b);
  return kept.length > 0 ? kept : [...OVERVIEW_RANGES_DAYS];
};

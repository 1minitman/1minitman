// MOD-18 small cells and ranges (plan §4.3 rules 12 and 15; [ADM A34], [ADM §4], [ADM A33]).

/** Rule 12: a cell counting fewer than this many members is shown as "<10", never its value. */
export const SMALL_CELL = 10;

/** Rule 15: no analytics read spans more than this many days (both ends counted). */
export const MAX_RANGE_DAYS = 90;

/**
 * A count of members as it may leave a read: its value, or suppressed when it is 1–9 (rule 12).
 * Zero is shown: it names nobody.
 */
export type MemberCell = { value: number; suppressed: false } | { value: null; suppressed: true };

export const memberCell = (count: number): MemberCell =>
  count > 0 && count < SMALL_CELL
    ? { value: null, suppressed: true }
    : { value: count, suppressed: false };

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

const small = (count: number | undefined): boolean =>
  count !== undefined && count > 0 && count < SMALL_CELL;

/** Four decimals, so a rate reads the same in every response and test. */
export const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

export const rateCell = (parts: RateParts): RateCell => {
  if (small(parts.denominatorMembers) || small(parts.numeratorMembers)) {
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

/**
 * Rule 12's second half: a total is not shown where it would reveal a suppressed cell. `total`
 * when no cell of its breakdown is suppressed, else null (withheld).
 */
export const totalUnlessRevealing = <T>(
  cells: readonly { suppressed: boolean }[],
  total: T,
): T | null => (cells.some((cell) => cell.suppressed) ? null : total);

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

/**
 * Throws a RangeError unless `range` is two ISO dates, `from` ≤ `to`, at most MAX_RANGE_DAYS days
 * long: bounds every read of the partitioned `analytics_events`, so a plan prunes to the months
 * the range touches.
 */
export const assertRange = (range: DayRange): void => {
  const from = Date.parse(`${range.from}T00:00:00Z`);
  const to = Date.parse(`${range.to}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) {
    throw new RangeError('analytics range: from and to must be ISO dates, from not after to');
  }
  if ((to - from) / DAY_MS + 1 > MAX_RANGE_DAYS) {
    throw new RangeError(`analytics range: at most ${MAX_RANGE_DAYS} days`);
  }
};

// The range and bucket rules of the network reads (MOD-17-API-03a, P-0844; TRX-618; plan §3.2,
// §4.1). Pure: the handler passes the configured widest range in.

export type Bucket = 'minute' | 'hour' | 'day';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The remote config key of the widest range a read accepts (migration 0243). */
export const MAX_RANGE_DAYS_KEY = 'network.max_range_days';

/** Plan §3.2: 1-minute buckets up to 24 hours, then hourly up to 7 days, then daily. */
export const bucketFor = (from: Date, to: Date): Bucket => {
  const span = to.getTime() - from.getTime();
  if (span <= DAY_MS) return 'minute';
  if (span <= 7 * DAY_MS) return 'hour';
  return 'day';
};

/** Why a range is refused, or null when it may be read. */
export const rangeProblem = (from: Date, to: Date, maxDays: number): string | null => {
  if (!(to.getTime() > from.getTime())) return 'The range must end after it starts';
  if (to.getTime() - from.getTime() > maxDays * DAY_MS) {
    return `The range may be at most ${maxDays} days wide`;
  }
  return null;
};

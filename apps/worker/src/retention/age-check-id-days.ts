import type { Database, withWorkerTx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// `retention.age_check_id_days` (P-1053; TRX-829; migration 0310): how long after its decision the
// ID a member sent for an age check is kept (1MM-DB-06 §4: 12 months; basis: Counsel). Read by the
// age-check ID part of `retention.purge` and by the evidence release, which stops holding an asset
// for an age check once the check is past this window.

type WorkerTx = Parameters<Parameters<typeof withWorkerTx>[1]>[0];

export const AGE_CHECK_ID_DAYS_KEY = 'retention.age_check_id_days';
/** DB-06 §4: 12 months after the decision; used when the key is missing or not a number. */
export const AGE_CHECK_ID_DAYS_FALLBACK = 365;
export const AGE_CHECK_ID_DAYS_MIN = 1;
export const AGE_CHECK_ID_DAYS_MAX = 365;

/** The days: the fallback when the value is not a number, else a whole number within the bounds. */
export const parseAgeCheckIdDays = (value: unknown): number => {
  const days = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(days)) return AGE_CHECK_ID_DAYS_FALLBACK;
  return Math.min(AGE_CHECK_ID_DAYS_MAX, Math.max(AGE_CHECK_ID_DAYS_MIN, Math.trunc(days)));
};

/** `retention.age_check_id_days`, read in the caller's transaction or on the pool. */
export const readAgeCheckIdDays = async (tx: WorkerTx | Database['db']): Promise<number> => {
  const [row] = (await tx.execute(sql`
    SELECT value FROM remote_config WHERE key = ${AGE_CHECK_ID_DAYS_KEY}`)) as unknown as {
    value: unknown;
  }[];
  return parseAgeCheckIdDays(row?.value ?? null);
};

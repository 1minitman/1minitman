import { FAILOVER_LOOKBACK, type QuerySql } from './otp-sms';

// A vendor down or recovered (P-1087, TRX-863, finding #5 of P-1082): the OTP failover's streak
// query (otp-sms.ts, GAP-MOD02-33) applied to every probed vendor. `vendor.health` raises
// `vendor.down` once per outage and `vendor.recovered` on the first good probe after it.

/** The key of migration 0323. */
export const VENDOR_DOWN_THRESHOLD_KEY = 'vendor.down_threshold';
/** Used while the key is missing, not set or out of its range: its seeded value. */
export const DEFAULT_VENDOR_DOWN_THRESHOLD = 3;
const THRESHOLD_MIN = 1;
const THRESHOLD_MAX = 60;

/** `vendor.down_threshold` when it is a whole number within 1..60, else 3. */
export const readVendorDownThreshold = async (sql: QuerySql): Promise<number> => {
  const [row] = await sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${VENDOR_DOWN_THRESHOLD_KEY}`;
  const value = row?.value;
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= THRESHOLD_MIN &&
    value <= THRESHOLD_MAX
    ? value
    : DEFAULT_VENDOR_DOWN_THRESHOLD;
};

export interface VendorOutage {
  vendor: string;
  /**
   * Set while the newest `threshold` probes or more all failed: the id of the oldest probe of
   * that run, stable while the outage lasts (the `vendor.down` dedupe key).
   */
  downSince: number | null;
  /**
   * Set when the newest probe passed and the run before it was an outage (`threshold` failed
   * probes or more): that outage's first probe id (the `vendor.recovered` dedupe key).
   */
  recoveredFrom: number | null;
}

/**
 * The two newest runs of equal probe outcomes of one vendor in the last day (gaps and islands, as
 * `otpFailoverState`), and what they say. A vendor with no probe in that day is neither.
 */
export const vendorOutage = async (
  sql: QuerySql,
  vendor: string,
  threshold: number,
): Promise<VendorOutage> => {
  const runs = await sql<{ ok: boolean; length: number; start_id: string }[]>`
    WITH ordered AS (
      SELECT id, ok,
             row_number() OVER (ORDER BY checked_at DESC, id DESC) AS pos,
             row_number() OVER (PARTITION BY ok ORDER BY checked_at DESC, id DESC) AS pos_in_outcome
        FROM vendor_health_checks
       WHERE vendor = ${vendor}
         AND checked_at > now() - ${FAILOVER_LOOKBACK}::interval
    )
    SELECT ok, count(*)::int AS length, (array_agg(id ORDER BY pos DESC))[1]::text AS start_id
      FROM ordered
     GROUP BY ok, pos - pos_in_outcome
     ORDER BY min(pos)
     LIMIT 2`;
  const [newest, before] = runs;
  const outage = (run: (typeof runs)[number] | undefined) =>
    run !== undefined && !run.ok && run.length >= threshold;
  return {
    vendor,
    downSince: outage(newest) ? Number(newest!.start_id) : null,
    recoveredFrom: newest?.ok && outage(before) ? Number(before!.start_id) : null,
  };
};

import { sql as drizzleSql } from 'drizzle-orm';
import type postgres from 'postgres';
import type { Tx } from './transactions';

// The one place that says which vendor sends one-time codes by SMS (GAP-MOD02-33, TRX-153).
// `vendor.health` (MOD-02-WRK-01) writes probe rows; this reads them with three remote-config keys
// seeded by migration 0025, so no code names a vendor. MOD-11's senders ask `otpSmsVendor`.

/** Either a pool or a transaction: both run tagged queries. */
export type QuerySql = postgres.Sql | postgres.TransactionSql;
/**
 * Where the reads run: a postgres.js pool or transaction, or a Drizzle transaction. P-1411
 * (TRX-1186): notifications.deliver asks inside its row's transaction, so it passes that one,
 * never taking a second connection of the pool while it holds one.
 */
type Sql = QuerySql | Pick<Tx, 'execute'>;

/** The same tagged query on either kind: postgres.js runs it, Drizzle binds the same values. */
const rows =
  <R extends Record<string, unknown>>(on: Sql) =>
  async (strings: TemplateStringsArray, ...values: unknown[]): Promise<R[]> => {
    if (typeof on === 'function') {
      const pool = on as postgres.Sql;
      return [...(await pool<R[]>(strings, ...(values as postgres.ParameterOrFragment<never>[])))];
    }
    return [...(await on.execute<R>(drizzleSql(strings, ...values)))] as R[];
  };

/** The keys of migration 0025. */
export const OTP_SMS_KEYS = {
  threshold: 'vendor.otp_failover_threshold',
  primary: 'vendor.otp_sms_primary',
  fallback: 'vendor.otp_sms_fallback',
} as const;

/** Used while `vendor.otp_failover_threshold` is not set (JSON null): its seeded value. */
export const DEFAULT_FAILOVER_THRESHOLD = 3;

/**
 * How far back the probe history is read. A streak older than this no longer counts, so a
 * primary that stopped being probed (its `probe_url` removed) returns to primary within a day.
 */
export const FAILOVER_LOOKBACK = '1 day';

export interface OtpSmsSettings {
  /** The primary vendor code, or null while the key is not set. */
  primary: string | null;
  /** The fallback vendor code, or null while the key is not set. */
  fallback: string | null;
  threshold: number;
}

export interface FailoverState extends OtpSmsSettings {
  /** True when the newest streak of `threshold` probes of the primary all failed. */
  failing: boolean;
  /** Id of the oldest probe of that streak: stable while the streak lasts (dedupe key). */
  streakStartId: number | null;
  /** The vendor that sends now: the fallback while the primary is failing and one is set. */
  active: string | null;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

const positiveInt = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_FAILOVER_THRESHOLD;

/** The three settings, each defaulted when its key is missing or not set. */
export const readOtpSmsSettings = async (sql: Sql): Promise<OtpSmsSettings> => {
  const found = await rows<{ key: string; value: unknown }>(sql)`
    SELECT key, value FROM remote_config
     WHERE key IN (${OTP_SMS_KEYS.threshold}, ${OTP_SMS_KEYS.primary}, ${OTP_SMS_KEYS.fallback})`;
  const value = (key: string) => found.find((row) => row.key === key)?.value;
  return {
    primary: text(value(OTP_SMS_KEYS.primary)),
    fallback: text(value(OTP_SMS_KEYS.fallback)),
    threshold: positiveInt(value(OTP_SMS_KEYS.threshold)),
  };
};

/**
 * The failover state, with hysteresis: the newest run of at least `threshold` equal probe
 * outcomes of the primary decides. `threshold` failures in a row turn failover on, and it stays on
 * through shorter runs of good probes until `threshold` good probes in a row turn it off. With no
 * such run in the last day (or no probes at all) the primary sends.
 */
export const otpFailoverState = async (
  sql: Sql,
  settings?: OtpSmsSettings,
): Promise<FailoverState> => {
  const current = settings ?? (await readOtpSmsSettings(sql));
  const off = { ...current, failing: false, streakStartId: null, active: current.primary };
  if (!current.primary) return off;
  // Gaps and islands: rows newest first; within one outcome, the difference of the two row
  // numbers is constant along a run of that outcome.
  const [streak] = await rows<{ ok: boolean; start_id: string }>(sql)`
    WITH ordered AS (
      SELECT id, ok,
             row_number() OVER (ORDER BY checked_at DESC, id DESC) AS pos,
             row_number() OVER (PARTITION BY ok ORDER BY checked_at DESC, id DESC) AS pos_in_outcome
        FROM vendor_health_checks
       WHERE vendor = ${current.primary}
         AND checked_at > now() - ${FAILOVER_LOOKBACK}::interval
    )
    SELECT ok, (array_agg(id ORDER BY pos DESC))[1]::text AS start_id
      FROM ordered
     GROUP BY ok, pos - pos_in_outcome
    HAVING count(*) >= ${current.threshold}
     ORDER BY min(pos)
     LIMIT 1`;
  if (!streak || streak.ok) return off;
  return {
    ...current,
    failing: true,
    streakStartId: Number(streak.start_id),
    active: current.fallback ?? current.primary,
  };
};

/** The vendor code that sends one-time codes by SMS now, or null while no primary is set. */
export const otpSmsVendor = async (sql: Sql): Promise<string | null> =>
  (await otpFailoverState(sql)).active;

import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from './transactions';

// Spotlight rules shared by the worker's `spotlight.schedule` and `spotlight.start`
// (MOD-07-WRK-02, P-0436, TRX-240) and the member and admin Spotlight routes (MOD-07-API-08), so
// both apply one eligibility rule and one on/off switch (MOD-07 plan §4.3 rule 23; GAP-MOD07-05,
// GAP-MOD07-29).

/**
 * The Redis sorted set of members live in Spotlight in a city (agreed with MOD-07-API-02): member
 * = user id, score = the turn's `ends_at` in epoch seconds; `none` for members with no city.
 */
export const spotlightLiveKey = (cityId: number | null): string =>
  `spotlight:live:${cityId ?? 'none'}`;

/** `spotlight.peak_window` (GAP-MOD07-29): local start and end hour, 0–24, end after start. */
export interface PeakWindow {
  startHour: number;
  endHour: number;
}

/** The window from the key's value, or null when not set or malformed (Spotlight then stays off). */
export const parsePeakWindow = (value: unknown): PeakWindow | null => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { start_hour: start, end_hour: end } = value as Record<string, unknown>;
  const hour = (h: unknown): h is number =>
    Number.isInteger(h) && (h as number) >= 0 && (h as number) <= 24;
  return hour(start) && hour(end) && end > start ? { startHour: start, endHour: end } : null;
};

export interface SpotlightConfig {
  /** Null when Spotlight is off, with the reason. */
  off: 'disabled' | 'peak_window_not_set' | 'turn_minutes_not_set' | null;
  peakWindow: PeakWindow | null;
  turnMinutes: number | null;
  /** ISO weekdays of the rotations, in order (`spotlight.rotation_weekdays`). */
  weekdays: number[];
  /** `spotlight.rotations_per_week`, at most 3 (the `turn_no` CHECK). */
  rotationsPerWeek: number;
  goldPriority: boolean;
}

const positiveInt = (value: unknown): number | null =>
  Number.isInteger(value) && (value as number) > 0 ? (value as number) : null;

/**
 * Spotlight's settings. Off while the `spotlight.enabled` flag is off, or the owner has not set
 * `spotlight.peak_window` or `spotlight.turn_minutes` (GAP-MOD07-05): nothing is planned or started,
 * and the member routes report Spotlight off.
 */
export const spotlightConfig = async (tx: Tx): Promise<SpotlightConfig> => {
  const rows = await tx.execute<{ key: string; value: unknown }>(sql`
    SELECT key, value FROM remote_config
     WHERE key IN ('spotlight.peak_window', 'spotlight.turn_minutes', 'spotlight.rotation_weekdays',
                   'spotlight.rotations_per_week', 'spotlight.gold_priority')`);
  const value = (key: string) => rows.find((row) => row.key === key)?.value ?? null;
  const [flag] = await tx.execute<{ enabled: boolean }>(sql`
    SELECT enabled FROM feature_flags WHERE key = 'spotlight.enabled'`);
  const peakWindow = parsePeakWindow(value('spotlight.peak_window'));
  const turnMinutes = positiveInt(value('spotlight.turn_minutes'));
  const weekdays = Array.isArray(value('spotlight.rotation_weekdays'))
    ? (value('spotlight.rotation_weekdays') as unknown[]).filter(
        (d): d is number => Number.isInteger(d) && (d as number) >= 1 && (d as number) <= 7,
      )
    : [];
  const off =
    flag?.enabled !== true
      ? 'disabled'
      : !peakWindow
        ? 'peak_window_not_set'
        : !turnMinutes
          ? 'turn_minutes_not_set'
          : null;
  return {
    off,
    peakWindow,
    turnMinutes,
    weekdays,
    rotationsPerWeek: Math.min(positiveInt(value('spotlight.rotations_per_week')) ?? 0, 3),
    goldPriority: value('spotlight.gold_priority') === true,
  };
};

/** True while Spotlight runs (see `spotlightConfig`). */
export const spotlightConfigured = async (tx: Tx): Promise<boolean> =>
  (await spotlightConfig(tx)).off === null;

/**
 * Rule 23's eligibility as a condition on a `users` row aliased `alias`: active and verified; a
 * profile neither hidden nor opted out; a role whose `spotlight.turns_per_week` is above 0 (Premium
 * and Gold); no live restriction scoped to `spotlight` or `discovery`.
 */
export const spotlightEligibleSql = (alias: string): SQL => {
  const u = sql.identifier(alias);
  return sql`(
    ${u}.status = 'active' AND ${u}.is_verified
    AND EXISTS (SELECT 1 FROM profiles sp_p
                 WHERE sp_p.user_id = ${u}.id AND NOT sp_p.is_hidden AND sp_p.paused_at IS NULL
                   AND NOT sp_p.spotlight_opt_out)
    AND coalesce((SELECT (sp_re.value #>> '{}')::int FROM role_entitlements sp_re
                   WHERE sp_re.role = ${u}.role AND sp_re.entitlement_key = 'spotlight.turns_per_week'),
                 0) > 0
    AND NOT EXISTS (SELECT 1 FROM account_restrictions sp_r
                     WHERE sp_r.user_id = ${u}.id AND sp_r.lifted_at IS NULL
                       AND sp_r.starts_at <= now() AND (sp_r.ends_at IS NULL OR sp_r.ends_at > now())
                       AND sp_r.scope && ARRAY['spotlight', 'discovery']::text[])
  )`;
};

/** Whether one member may have a Spotlight turn now (rule 23). */
export const spotlightEligible = async (tx: Tx, userId: string): Promise<boolean> => {
  const [row] = await tx.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = ${userId}::uuid AND ${spotlightEligibleSql('u')})
      AS ok`);
  return row?.ok === true;
};

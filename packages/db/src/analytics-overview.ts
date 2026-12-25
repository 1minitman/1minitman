import { sql, type SQL } from 'drizzle-orm';
import { assertRange, type DayRange, mauWindowDays } from './analytics-cells';
import type { Tx } from './transactions';

// The A33 overview's reads (MOD-18-API-03, P-0970, TRX-745), for the admin API (`app_admin_api`)
// only. They return raw counts: the API applies rule 12 (a count of members 1–9 leaves as "<10")
// after summing, so a sum over countries is never built from suppressed parts. The views are read
// as `stats.refresh` last left them (never refreshed at request time).

export type OverviewInterval = 'day' | 'week';

const n = (value: unknown): number => Number(value ?? 0);

/** The bucket a day falls in: itself, or its ISO week's Monday. */
const bucket = (interval: OverviewInterval, day: SQL): SQL =>
  interval === 'week' ? sql`date_trunc('week', ${day})::date` : sql`${day}::date`;

/** One bucket of the KPI views; a figure the view lacks is null. */
export interface KpiPoint {
  start: string;
  signups: number;
  onboardingCompleted: number | null;
  verified: number;
  matches: number;
  maybeMatches: number;
  introsStarted: number | null;
  introsCompleted: number;
  messagesSent: number;
}

/**
 * The KPI series over `range`: from `mv_admin_daily_kpis` for all markets (`countries` null), or
 * from `mv_admin_daily_kpis_by_country` summed over `countries` (member country; `ZZ`: none),
 * which has no onboarding or intros-started figure. Buckets without a row are absent.
 */
export const kpiSeries = async (
  tx: Tx,
  range: DayRange,
  interval: OverviewInterval,
  countries: readonly string[] | null,
): Promise<KpiPoint[]> => {
  assertRange(range);
  const start = bucket(interval, sql`day`);
  const rows = (await tx.execute(
    countries === null
      ? sql`
    SELECT ${start}::text AS start, sum(signups) AS signups,
           sum(onboarding_completed) AS onboarding_completed, sum(verified) AS verified,
           sum(matches) AS matches, sum(maybe_matches) AS maybe_matches,
           sum(intros_started) AS intros_started, sum(intros_completed) AS intros_completed,
           sum(messages_sent) AS messages_sent
      FROM mv_admin_daily_kpis
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date
     GROUP BY 1 ORDER BY 1`
      : sql`
    SELECT ${start}::text AS start, sum(signups) AS signups, NULL AS onboarding_completed,
           sum(verified) AS verified, sum(matches) AS matches, sum(maybe_matches) AS maybe_matches,
           NULL AS intros_started, sum(intros_completed) AS intros_completed,
           sum(messages_sent) AS messages_sent
      FROM mv_admin_daily_kpis_by_country
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date
       AND country = ANY(${`{${countries.join(',')}}`}::text[])
     GROUP BY 1 ORDER BY 1`,
  )) as unknown as Record<string, unknown>[];
  return rows.map((r) => ({
    start: String(r.start),
    signups: n(r.signups),
    onboardingCompleted: r.onboarding_completed === null ? null : n(r.onboarding_completed),
    verified: n(r.verified),
    matches: n(r.matches),
    maybeMatches: n(r.maybe_matches),
    introsStarted: r.intros_started === null ? null : n(r.intros_started),
    introsCompleted: n(r.intros_completed),
    messagesSent: n(r.messages_sent),
  }));
};

/** One bucket and product of `mv_revenue_daily` (production only; US cents). */
export interface RevenuePoint {
  start: string;
  productCode: string;
  grossUsdCents: number;
  refundsUsdCents: number;
}

/** The revenue series over `range`, per product, all markets (as A23 reads it). */
export const revenueSeries = async (
  tx: Tx,
  range: DayRange,
  interval: OverviewInterval,
): Promise<RevenuePoint[]> => {
  assertRange(range);
  const rows = (await tx.execute(sql`
    SELECT ${bucket(interval, sql`day`)}::text AS start, product_code,
           sum(gross_usd_cents) AS gross, sum(refunds_usd_cents) AS refunds
      FROM mv_revenue_daily
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date
     GROUP BY 1, 2 ORDER BY 1, 2`)) as unknown as Record<string, unknown>[];
  return rows.map((r) => ({
    start: String(r.start),
    productCode: String(r.product_code),
    grossUsdCents: n(r.gross),
    refundsUsdCents: n(r.refunds),
  }));
};

/** Distinct members with an event per UTC day in `range`, in all markets or in `countries`. */
export const dailyActiveSeries = async (
  tx: Tx,
  range: DayRange,
  countries: readonly string[] | null,
): Promise<{ start: string; members: number }[]> => {
  assertRange(range);
  const rows = (await tx.execute(sql`
    SELECT (occurred_at AT TIME ZONE 'UTC')::date::text AS start, count(DISTINCT user_id) AS members
      FROM analytics_events
     WHERE user_id IS NOT NULL
       AND occurred_at >= ${range.from}::date::timestamp AT TIME ZONE 'UTC'
       AND occurred_at < (${range.to}::date + 1)::timestamp AT TIME ZONE 'UTC'
       ${countries === null ? sql`` : sql`AND country = ANY(${`{${countries.join(',')}}`}::text[])`}
     GROUP BY 1 ORDER BY 1`)) as unknown as { start: string; members: unknown }[];
  return rows.map((r) => ({ start: r.start, members: n(r.members) }));
};

/**
 * Metric `mau` (rule 14): distinct members with an event in the 30 UTC days ending `day`, in all
 * markets or in `countries`; a distinct count over the window, never a sum of days.
 */
export const monthlyActiveCount = async (
  tx: Tx,
  day: string,
  countries: readonly string[] | null,
): Promise<number> => {
  const days = await mauWindowDays(tx);
  const [row] = (await tx.execute(sql`
    SELECT count(DISTINCT user_id) AS members FROM analytics_events
     WHERE user_id IS NOT NULL
       AND occurred_at >= (${day}::date - ${days - 1}::int)::timestamp AT TIME ZONE 'UTC'
       AND occurred_at < (${day}::date + 1)::timestamp AT TIME ZONE 'UTC'
       ${countries === null ? sql`` : sql`AND country = ANY(${`{${countries.join(',')}}`}::text[])`}`)) as unknown as {
    members: unknown;
  }[];
  return n(row?.members);
};

/** Rule 16: when each named view was last refreshed (`stats_view_refreshes`, migration 0275). */
export const viewsRefreshedAt = async (
  tx: Tx,
  views: readonly string[],
): Promise<Map<string, string>> => {
  const rows = (await tx.execute(sql`
    SELECT view_name, to_char(refreshed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
      FROM stats_view_refreshes
     WHERE view_name = ANY(${`{${views.join(',')}}`}::text[])`)) as unknown as {
    view_name: string;
    at: string;
  }[];
  return new Map(rows.map((r) => [r.view_name, r.at]));
};

/** Open and overdue moderation cases over every case kind (`mv_moderation_sla`). */
export const moderationTotals = async (tx: Tx): Promise<{ open: number; overdue: number }> => {
  const [row] = (await tx.execute(sql`
    SELECT coalesce(sum(open_cases), 0) AS open, coalesce(sum(overdue), 0) AS overdue
      FROM mv_moderation_sla`)) as unknown as { open: unknown; overdue: unknown }[];
  return { open: n(row?.open), overdue: n(row?.overdue) };
};

/** Payment disputes still open: waiting for our response or under the provider's review. */
export const openDisputes = async (tx: Tx): Promise<number> => {
  const [row] = (await tx.execute(sql`
    SELECT count(*) AS n FROM disputes WHERE status IN ('needs_response', 'under_review')`)) as unknown as {
    n: unknown;
  }[];
  return n(row?.n);
};

/** Members whose cached role differs from the computed one (`v_role_drift`). */
export const roleDriftCount = async (tx: Tx): Promise<number> => {
  const [row] = (await tx.execute(sql`SELECT count(*) AS n FROM v_role_drift`)) as unknown as {
    n: unknown;
  }[];
  return n(row?.n);
};

import { type SQL, sql } from 'drizzle-orm';
import { assertRange, type DayRange, type MemberCell, round4, cellRules } from './analytics-cells';
import { type AnalyticsScope, dayAfter, dayStart, scopedMembersSql } from './analytics-scope';
import type { Tx } from './transactions';

// MOD-18-API-04 (P-0606; plan §3.5 registry "Retention", [ADM A34]): the retention matrix, for the
// admin API (`app_admin_api`) only. Aggregates only (rule 11).

/** Rule 15's bound on how far the matrix reaches: 13 weeks or 3 months after a cohort starts. */
export const MAX_RETENTION_PERIODS = { week: 13, month: 3 } as const;

export interface RetentionQuery {
  /** Members whose basis instant falls on these UTC days form the cohorts. */
  range: DayRange;
  cohort: 'week' | 'month';
  basis: 'signup' | 'verified';
  /** Periods 0 … periods − 1 after each cohort's start. */
  periods: number;
  scopes: readonly AnalyticsScope[];
  country?: string;
}

export interface RetentionRow {
  /** The cohort's first day (UTC; a Monday for weeks, the 1st for months). */
  cohort: string;
  size: MemberCell;
  periods: { n: number; active: MemberCell; share: number | null }[];
}

/**
 * Metric `retention` (registry: "share of a sign-up (or verified) cohort with any
 * `analytics_events` row in week or month n"). Cohorts are calendar weeks (ISO, Monday) or months
 * of the basis instant (`users.created_at` or `users.verified_at`), UTC. Period n is the n-th
 * calendar week or month from the cohort's start (0 = the cohort's own). Active = at least one
 * event in that period (only members who allow analytics have events). Sizes and counts are member
 * cells (1–9 suppressed); a share is shown only when both are. At most 90 cohort days and
 * `MAX_RETENTION_PERIODS` periods, so the event read is bounded on its partition key.
 */
export const retention = async (tx: Tx, query: RetentionQuery): Promise<RetentionRow[]> => {
  assertRange(query.range);
  const max = MAX_RETENTION_PERIODS[query.cohort];
  if (!Number.isInteger(query.periods) || query.periods < 1 || query.periods > max) {
    throw new RangeError(`retention: periods must be 1 to ${max}`);
  }
  const unit: SQL = query.cohort === 'week' ? sql`'week'` : sql`'month'`;
  const step: SQL =
    query.cohort === 'week' ? sql`make_interval(weeks => 1)` : sql`make_interval(months => 1)`;
  const basisAt: SQL = query.basis === 'signup' ? sql`u.created_at` : sql`u.verified_at`;
  const cohortOf = (at: SQL): SQL => sql`date_trunc(${unit}, ${at} AT TIME ZONE 'UTC')`;
  const periodOf: SQL =
    query.cohort === 'week'
      ? sql`((${cohortOf(sql`e.occurred_at`)})::date - c.cohort::date) / 7`
      : sql`(extract(year FROM e.occurred_at AT TIME ZONE 'UTC') * 12
             + extract(month FROM e.occurred_at AT TIME ZONE 'UTC'))
            - (extract(year FROM c.cohort) * 12 + extract(month FROM c.cohort))`;
  const lo: SQL = sql`(${cohortOf(dayStart(query.range.from))}) AT TIME ZONE 'UTC'`;
  const hi: SQL = sql`(${cohortOf(dayStart(query.range.to))} + ${step} * ${query.periods}) AT TIME ZONE 'UTC'`;

  const { memberCell } = await cellRules(tx);
  const rows = (await tx.execute(sql`
    WITH m AS (${scopedMembersSql(
      query.scopes,
      query.country ? { country: query.country } : {},
      sql`${basisAt} >= ${dayStart(query.range.from)} AND ${basisAt} < ${dayAfter(query.range.to)}`,
    )}),
    c AS (
      SELECT m.id, ${cohortOf(query.basis === 'signup' ? sql`m.created_at` : sql`m.verified_at`)} AS cohort
        FROM m
    ),
    a AS (
      SELECT DISTINCT c.id, c.cohort, (${periodOf})::int AS n
        FROM c JOIN analytics_events e ON e.user_id = c.id
       WHERE e.occurred_at >= ${lo} AND e.occurred_at < ${hi}
    )
    SELECT c.cohort::date::text AS cohort, NULL::int AS n, count(*) AS members FROM c GROUP BY c.cohort
    UNION ALL
    SELECT a.cohort::date::text, a.n, count(*) FROM a
     WHERE a.n BETWEEN 0 AND ${query.periods - 1}
     GROUP BY a.cohort, a.n
     ORDER BY 1, 2 NULLS FIRST`)) as unknown as {
    cohort: string;
    n: number | null;
    members: unknown;
  }[];

  const cohorts = [...new Set(rows.map((row) => row.cohort))].sort();
  return cohorts.map((cohort) => {
    const sizeCount = Number(rows.find((r) => r.cohort === cohort && r.n === null)?.members ?? 0);
    const size = memberCell(sizeCount);
    return {
      cohort,
      size,
      periods: Array.from({ length: query.periods }, (_, n) => {
        const count = Number(rows.find((r) => r.cohort === cohort && r.n === n)?.members ?? 0);
        const active = memberCell(count);
        const share =
          size.suppressed || active.suppressed || sizeCount === 0
            ? null
            : round4(count / sizeCount);
        return { n, active, share };
      }),
    };
  });
};

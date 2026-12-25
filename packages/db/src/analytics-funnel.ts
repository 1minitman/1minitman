import { type SQL, sql } from 'drizzle-orm';
import {
  assertRange,
  type DayRange,
  type MemberCell,
  round4,
  totalUnlessRevealing,
  cellRules,
} from './analytics-cells';
import {
  type AnalyticsScope,
  dayAfter,
  dayStart,
  type MemberFilter,
  scopedMembersSql,
} from './analytics-scope';
import type { Tx } from './transactions';

// MOD-18-API-04 (P-0606; plan §3.5 registry, [ADM A34]): the funnel, for the admin API
// (`app_admin_api`) only. Aggregates only; no member id leaves the read (rule 11).

/** The funnel steps in order (registry: Sign-up … Paid). */
export const FUNNEL_STEPS = [
  'signup',
  'onboarded',
  'verified',
  'first_match',
  'first_intro',
  'first_chat',
  'paid',
] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];

export type FunnelBreakdown = 'country' | 'platform' | 'signup_path' | 'locale';

export interface FunnelQuery {
  /** The sign-up cohort: members whose `users.created_at` falls on these UTC days. */
  range: DayRange;
  /** Each step counts only if reached within this many days of sign-up. */
  withinDays: 7 | 30 | 90;
  scopes: readonly AnalyticsScope[];
  filter?: MemberFilter;
  breakdown?: FunnelBreakdown;
}

export interface FunnelStepCell {
  step: FunnelStep;
  members: MemberCell;
  /** Members at this step ÷ members at the step before; null for the first step, or when either is suppressed or the step before is 0. */
  conversion: number | null;
}

export interface FunnelTotalCell {
  step: FunnelStep;
  /** Null: withheld, because a segment's cell at this step is suppressed (rule 12). */
  members: MemberCell | null;
  conversion: number | null;
}

export interface FunnelResult {
  /** One row per segment value when broken down; empty otherwise. */
  segments: { segment: string; steps: FunnelStepCell[] }[];
  total: FunnelTotalCell[];
}

const SEGMENT: Record<FunnelBreakdown, SQL> = {
  country: sql`m.country`,
  platform: sql`m.platform`,
  signup_path: sql`m.signup_path`,
  locale: sql`m.locale`,
};

const conversions = (counts: (MemberCell | null)[]): (number | null)[] =>
  counts.map((cell, i) => {
    const before = i === 0 ? null : counts[i - 1];
    if (!cell || !before || cell.suppressed || before.suppressed || before.value === 0) {
      return null;
    }
    return round4(cell.value / before.value);
  });

/**
 * Metric `funnel` (registry "Funnel conversion"; coordinator, 16 Dec 2026). The cohort is the
 * members who signed up in `range` (UTC days), in scope and filter. A member reaches a step when it
 * happened within `withinDays` days of sign-up **and** the member reached every step before it (an
 * ordered funnel, so no step exceeds the one before):
 *
 * - `onboarded`: `users.onboarding_completed_at`; `verified`: `users.verified_at`;
 * - `first_match`: the member's first `matches` row, either side, either kind;
 * - `first_intro`: the first `intro_sessions.started_at`, either side;
 * - `first_chat`: the first `conversations` row in state `open`, either side (its `created_at`);
 * - `paid`: the first succeeded production `transactions` row of kind `purchase` or
 *   `trial_conversion` for `premium_monthly` or `gold_monthly`.
 *
 * Conversion = members at step n ÷ members at step n−1. Every count is a member cell (1–9
 * suppressed); a total step is withheld where a segment's cell at that step is suppressed. Platform
 * is the first device's (`firstPlatformSql`; `unknown` without one).
 */
export const funnel = async (tx: Tx, query: FunnelQuery): Promise<FunnelResult> => {
  assertRange(query.range);
  const within = sql`make_interval(days => ${query.withinDays})`;
  const by = query.breakdown ? SEGMENT[query.breakdown] : sql`NULL::text`;
  const reachedBy = (at: SQL) => sql`coalesce(${at} <= m.created_at + ${within}, false)`;
  const { memberCell } = await cellRules(tx);
  const rows = (await tx.execute(sql`
    WITH m AS (${scopedMembersSql(
      query.scopes,
      query.filter,
      sql`u.created_at >= ${dayStart(query.range.from)} AND u.created_at < ${dayAfter(query.range.to)}`,
    )}),
    r AS (
      SELECT ${by} AS segment,
             ${reachedBy(sql`m.onboarding_completed_at`)} AS s1,
             ${reachedBy(sql`m.verified_at`)} AS s2,
             ${reachedBy(sql`(SELECT min(x.created_at) FROM matches x
                               WHERE x.user_a = m.id OR x.user_b = m.id)`)} AS s3,
             ${reachedBy(sql`(SELECT min(i.started_at) FROM intro_sessions i
                               WHERE i.user_a = m.id OR i.user_b = m.id)`)} AS s4,
             ${reachedBy(sql`(SELECT min(c.created_at) FROM conversations c
                               WHERE c.state = 'open' AND (c.user_a = m.id OR c.user_b = m.id))`)} AS s5,
             ${reachedBy(sql`(SELECT min(t.occurred_at) FROM transactions t
                                JOIN products pr ON pr.id = t.product_id
                               WHERE t.user_id = m.id AND t.status = 'succeeded'
                                 AND t.environment = 'production'
                                 AND t.kind IN ('purchase', 'trial_conversion')
                                 AND pr.code IN ('premium_monthly', 'gold_monthly'))`)} AS s6
        FROM m
    )
    SELECT segment, GROUPING(segment) AS is_total,
           count(*) AS c0,
           count(*) FILTER (WHERE s1) AS c1,
           count(*) FILTER (WHERE s1 AND s2) AS c2,
           count(*) FILTER (WHERE s1 AND s2 AND s3) AS c3,
           count(*) FILTER (WHERE s1 AND s2 AND s3 AND s4) AS c4,
           count(*) FILTER (WHERE s1 AND s2 AND s3 AND s4 AND s5) AS c5,
           count(*) FILTER (WHERE s1 AND s2 AND s3 AND s4 AND s5 AND s6) AS c6
      FROM r
     GROUP BY GROUPING SETS ((segment), ())
     ORDER BY GROUPING(segment), segment`)) as unknown as (Record<string, unknown> & {
    segment: string | null;
    is_total: unknown;
  })[];

  const countsOf = (row: Record<string, unknown> | undefined): number[] =>
    FUNNEL_STEPS.map((_, i) => Number(row?.[`c${i}`] ?? 0));
  const stepCells = (counts: number[]): FunnelStepCell[] => {
    const cells = counts.map(memberCell);
    const conv = conversions(cells);
    return FUNNEL_STEPS.map((step, i) => ({ step, members: cells[i]!, conversion: conv[i]! }));
  };

  const totalRow = rows.find((row) => Number(row.is_total) === 1);
  const segments = query.breakdown
    ? rows
        .filter((row) => Number(row.is_total) === 0)
        .map((row) => ({ segment: String(row.segment), steps: stepCells(countsOf(row)) }))
    : [];
  const totalCells: (MemberCell | null)[] = countsOf(totalRow).map((count, i) =>
    totalUnlessRevealing(
      segments.map((segment) => segment.steps[i]!.members),
      memberCell(count),
    ),
  );
  const totalConv = conversions(totalCells);
  return {
    segments,
    total: FUNNEL_STEPS.map((step, i) => ({
      step,
      members: totalCells[i]!,
      conversion: totalConv[i]!,
    })),
  };
};

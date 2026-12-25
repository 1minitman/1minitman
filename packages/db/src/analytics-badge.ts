import { sql } from 'drizzle-orm';
import { assertRange, type DayRange, type RateCell, cellRules } from './analytics-cells';
import { type AnalyticsScope, dayAfter, dayStart, memberScopeSql } from './analytics-scope';
import type { Tx } from './transactions';

// MOD-18-API-04 (P-0606; plan §3.5 registry, [UF §13.2], [TR §15.1]): the badge launch measures, for
// the admin API (`app_admin_api`) only. Aggregates only (rule 11).

export interface BadgeQuery {
  range: DayRange;
  scopes: readonly AnalyticsScope[];
  country?: string;
}

export interface BadgeMeasures {
  submittedWithin7Days: RateCell;
  decidedAutomatically: RateCell;
  /** `decided_at − submitted_at` in seconds; null when suppressed or nothing decided. */
  decisionTime: { p50Seconds: number | null; p90Seconds: number | null; suppressed: boolean };
}

/**
 * - `badge_submitted_7d`: members who signed up in `range` (UTC days) with a badge application
 *   `submitted_at` ≤ `users.created_at` + 7 days ÷ that sign-up cohort; both counts of members.
 * - `badge_auto_decided`: applications decided in `range` (`decided_at` set) with `auto_decided` ÷
 *   applications decided; the applicants are members, so both parts follow the member rule.
 * - `badge_decision_time`: percentiles (p50, p90, continuous) of `decided_at − submitted_at` over
 *   applications decided in `range`; suppressed when their members number 1–9.
 *
 * Scope and country place an application by its member.
 */
export const badgeMeasures = async (tx: Tx, query: BadgeQuery): Promise<BadgeMeasures> => {
  assertRange(query.range);
  const from = dayStart(query.range.from);
  const to = dayAfter(query.range.to);
  const { rateCell, isSmall } = await cellRules(tx);
  const [row] = (await tx.execute(sql`
    WITH s AS (
      SELECT u.id, u.created_at FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE ${memberScopeSql(query.scopes)}
         ${query.country ? sql`AND coalesce(u.country::text, 'ZZ') = ${query.country}` : sql``}
    ),
    cohort AS (SELECT id, created_at FROM s WHERE created_at >= ${from} AND created_at < ${to}),
    dec AS (
      SELECT b.user_id, b.auto_decided, extract(epoch FROM b.decided_at - b.submitted_at) AS seconds
        FROM badge_applications b JOIN s ON s.id = b.user_id
       WHERE b.decided_at >= ${from} AND b.decided_at < ${to} AND b.submitted_at IS NOT NULL
    )
    SELECT
      (SELECT count(*) FROM cohort) AS cohort,
      (SELECT count(*) FROM cohort c WHERE EXISTS (
         SELECT 1 FROM badge_applications b WHERE b.user_id = c.id
            AND b.submitted_at <= c.created_at + make_interval(days => 7))) AS submitted,
      (SELECT count(*) FROM dec) AS decided,
      (SELECT count(DISTINCT user_id) FROM dec) AS decided_members,
      (SELECT count(*) FROM dec WHERE auto_decided) AS auto,
      (SELECT count(DISTINCT user_id) FROM dec WHERE auto_decided) AS auto_members,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) FROM dec) AS p50,
      (SELECT percentile_cont(0.9) WITHIN GROUP (ORDER BY seconds) FROM dec) AS p90`)) as unknown as Record<
    string,
    unknown
  >[];
  const n = (key: string): number => Number(row?.[key] ?? 0);
  const decidedMembers = n('decided_members');
  const suppressed = isSmall(decidedMembers);
  const seconds = (key: string): number | null =>
    suppressed || row?.[key] == null ? null : Number(row[key]);
  return {
    submittedWithin7Days: rateCell({
      numerator: n('submitted'),
      denominator: n('cohort'),
      denominatorMembers: n('cohort'),
      numeratorMembers: n('submitted'),
    }),
    decidedAutomatically: rateCell({
      numerator: n('auto'),
      denominator: n('decided'),
      denominatorMembers: decidedMembers,
      numeratorMembers: n('auto_members'),
    }),
    decisionTime: { p50Seconds: seconds('p50'), p90Seconds: seconds('p90'), suppressed },
  };
};

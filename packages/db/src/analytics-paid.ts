import { type SQL, sql } from 'drizzle-orm';
import {
  assertRange,
  type DayRange,
  type MemberCell,
  type RateCell,
  cellRules,
} from './analytics-cells';
import { type AnalyticsScope, dayAfter, dayStart, memberScopeSql } from './analytics-scope';
import type { Tx } from './transactions';

// MOD-18-API-04 (P-0606; plan §3.5 registry "Paid", "Verified → Premium within 30 days", "Monthly
// paid retention"; [ADM A34], [UF §13.2]): for the admin API (`app_admin_api`) only. Members are
// counted, never listed (rule 11).

export interface PaidQuery {
  range: DayRange;
  scopes: readonly AnalyticsScope[];
  country?: string;
}

export interface PaidMeasures {
  /** Members whose first paid transaction falls in the range. */
  firstPaid: MemberCell;
  verifiedToPremium30Days: RateCell;
  /** One row per calendar month the range touches. */
  monthlyPaidRetention: { month: string; retention: RateCell }[];
}

/**
 * A member's first paid instant (registry "Paid"): the earliest succeeded production `transactions`
 * row of kind `purchase` or `trial_conversion` for one of `products` (by code), over `s.id`.
 */
const firstPaidAt = (codes: SQL): SQL => sql`(
  SELECT min(t.occurred_at) FROM transactions t JOIN products pr ON pr.id = t.product_id
   WHERE t.user_id = s.id AND t.status = 'succeeded' AND t.environment = 'production'
     AND t.kind IN ('purchase', 'trial_conversion') AND pr.code IN ${codes})`;

/**
 * - `first_paid`: members whose first paid instant (`premium_monthly` or `gold_monthly`) is in
 *   `range` (UTC days): a member cell.
 * - `verified_to_premium_30d`: members verified in `range` whose first paid instant for
 *   `premium_monthly` is ≤ `verified_at` + 30 days ÷ members verified in `range`; both members.
 * - `monthly_paid_retention` (coordinator, 16 Dec 2026): for each calendar month (UTC) the range
 *   touches, members with a production subscription paying at the month's first instant and still
 *   paying at its last ÷ those paying at its first. Paying runs from the trial's end (or creation
 *   when no trial) until `lapsed_at`, or until `updated_at` for a subscription now `refunded` or
 *   `revoked`; read from `subscriptions` alone (its current row), so a lapse later undone reads as
 *   never lapsed. Both counts are members.
 *
 * Scope and country place each row by its member.
 */
export const paidMeasures = async (tx: Tx, query: PaidQuery): Promise<PaidMeasures> => {
  assertRange(query.range);
  const from = dayStart(query.range.from);
  const to = dayAfter(query.range.to);
  const paidCodes = sql`('premium_monthly', 'gold_monthly')`;
  const premium = sql`('premium_monthly')`;
  const { memberCell, rateCell } = await cellRules(tx);
  const [row] = (await tx.execute(sql`
    WITH s AS (
      SELECT u.id, u.verified_at FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE ${memberScopeSql(query.scopes)}
         ${query.country ? sql`AND coalesce(u.country::text, 'ZZ') = ${query.country}` : sql``}
    ),
    v AS (
      SELECT s.id, s.verified_at, ${firstPaidAt(premium)} AS premium_at
        FROM s WHERE s.verified_at >= ${from} AND s.verified_at < ${to}
    )
    SELECT
      (SELECT count(*) FROM s WHERE ${firstPaidAt(paidCodes)} >= ${from}
                                AND ${firstPaidAt(paidCodes)} < ${to}) AS first_paid,
      (SELECT count(*) FROM v) AS verified,
      (SELECT count(*) FROM v
        WHERE premium_at <= verified_at + make_interval(days => 30)) AS verified_premium`)) as unknown as Record<
    string,
    unknown
  >[];

  const months = (await tx.execute(sql`
    WITH s AS (
      SELECT u.id FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE ${memberScopeSql(query.scopes)}
         ${query.country ? sql`AND coalesce(u.country::text, 'ZZ') = ${query.country}` : sql``}
    ),
    sub AS (
      SELECT x.user_id, coalesce(x.trial_end, x.created_at) AS paying_from,
             coalesce(x.lapsed_at,
                      CASE WHEN x.status IN ('refunded', 'revoked') THEN x.updated_at END,
                      'infinity'::timestamptz) AS paying_until
        FROM subscriptions x JOIN s ON s.id = x.user_id
       WHERE x.environment = 'production'
    ),
    mo AS (
      SELECT g AS month_start, g + make_interval(months => 1) AS next_start
        FROM generate_series(date_trunc('month', ${from} AT TIME ZONE 'UTC'),
                             date_trunc('month', (${to} - make_interval(secs => 0.000001)) AT TIME ZONE 'UTC'),
                             make_interval(months => 1)) g
    )
    SELECT mo.month_start::date::text AS month,
           count(DISTINCT sub.user_id) AS at_start,
           count(DISTINCT sub.user_id) FILTER (
             WHERE sub.paying_until >= mo.next_start AT TIME ZONE 'UTC') AS at_end
      FROM mo LEFT JOIN sub
        ON sub.paying_from <= mo.month_start AT TIME ZONE 'UTC'
       AND sub.paying_until > mo.month_start AT TIME ZONE 'UTC'
     GROUP BY mo.month_start ORDER BY mo.month_start`)) as unknown as {
    month: string;
    at_start: unknown;
    at_end: unknown;
  }[];

  const n = (key: string): number => Number(row?.[key] ?? 0);
  return {
    firstPaid: memberCell(n('first_paid')),
    verifiedToPremium30Days: rateCell({
      numerator: n('verified_premium'),
      denominator: n('verified'),
      denominatorMembers: n('verified'),
      numeratorMembers: n('verified_premium'),
    }),
    monthlyPaidRetention: months.map((m) => {
      const atStart = Number(m.at_start);
      const atEnd = Number(m.at_end);
      return {
        month: m.month,
        retention: rateCell({
          numerator: atEnd,
          denominator: atStart,
          denominatorMembers: atStart,
          numeratorMembers: atEnd,
        }),
      };
    }),
  };
};

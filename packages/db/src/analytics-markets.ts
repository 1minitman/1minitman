import { sql } from 'drizzle-orm';
import {
  assertRange,
  type DayRange,
  type MemberCell,
  type RateCell,
  totalUnlessRevealing,
  cellRules,
} from './analytics-cells';
import { type AnalyticsScope, dayAfter, dayStart, memberScopeSql } from './analytics-scope';
import type { Tx } from './transactions';

// MOD-18-API-04 (P-0606; plan §3.2 [ADM A34] "Markets table: the above, per country"; the column
// set as the coordinator accepted it, 16 Dec 2026): for the admin API (`app_admin_api`) only.

export interface MarketsQuery {
  range: DayRange;
  scopes: readonly AnalyticsScope[];
}

export interface MarketRow {
  /** ISO 3166-1 alpha-2 of the member's country; `ZZ` for none. */
  country: string;
  signups: MemberCell;
  verified: MemberCell;
  /** Matches created with a member of this country on either side (an event count). */
  matches: number;
  active: MemberCell;
  reportsPer1000Active: RateCell;
  paid: MemberCell;
}

export interface MarketsTotal {
  /** Null where a country's cell in the column is suppressed (rule 12: the total would reveal it). */
  signups: MemberCell | null;
  verified: MemberCell | null;
  /** Distinct matches (a match across two countries counts once). */
  matches: number;
  active: MemberCell | null;
  reportsPer1000Active: RateCell | null;
  paid: MemberCell | null;
}

/**
 * Metric `markets`: per member country in scope, over `range` (UTC days):
 *
 * - sign-ups (`users.created_at`), verified (`users.verified_at`): members;
 * - matches created with a member of the country on either side: events, shown as counted;
 * - active: members whose `users.last_active_at` is in the range (DEC-046 (a): operational, not
 *   consent-gated; the latest activity only, so a range ending in the past undercounts; P-0958);
 * - reports per 1,000 active: reports created about the country's members ÷ active × 1,000;
 * - paid: members whose first paid instant (as `paidMeasures`) is in the range.
 *
 * A country appears when any of these is non-zero. Member counts are member cells; the total row
 * withholds a column where any country's cell is suppressed.
 */
export const markets = async (
  tx: Tx,
  query: MarketsQuery,
): Promise<{ rows: MarketRow[]; total: MarketsTotal }> => {
  assertRange(query.range);
  const from = dayStart(query.range.from);
  const to = dayAfter(query.range.to);
  const { memberCell, rateCell } = await cellRules(tx);
  const rows = (await tx.execute(sql`
    WITH s AS (
      SELECT u.id, coalesce(u.country::text, 'ZZ') AS country, u.created_at, u.verified_at,
             u.last_active_at, fp.at AS first_paid_at
        FROM users u LEFT JOIN profiles p ON p.user_id = u.id
        LEFT JOIN LATERAL (
          SELECT min(t.occurred_at) AS at FROM transactions t JOIN products pr ON pr.id = t.product_id
           WHERE t.user_id = u.id AND t.status = 'succeeded' AND t.environment = 'production'
             AND t.kind IN ('purchase', 'trial_conversion')
             AND pr.code IN ('premium_monthly', 'gold_monthly')) fp ON true
       WHERE ${memberScopeSql(query.scopes)}
    ),
    per AS (
      SELECT s.country,
             count(*) FILTER (WHERE s.created_at >= ${from} AND s.created_at < ${to}) AS signups,
             count(*) FILTER (WHERE s.verified_at >= ${from} AND s.verified_at < ${to}) AS verified,
             count(*) FILTER (WHERE s.last_active_at >= ${from} AND s.last_active_at < ${to})
               AS active,
             count(*) FILTER (WHERE s.first_paid_at >= ${from} AND s.first_paid_at < ${to}) AS paid
        FROM s GROUP BY s.country
    ),
    mt AS (
      SELECT x.id, s.country FROM matches x
        JOIN s ON s.id IN (x.user_a, x.user_b)
       WHERE x.created_at >= ${from} AND x.created_at < ${to}
    ),
    rp AS (
      SELECT s.country, count(*) AS reports FROM reports r JOIN s ON s.id = r.reported_user_id
       WHERE r.created_at >= ${from} AND r.created_at < ${to} GROUP BY s.country
    )
    SELECT per.country, per.signups, per.verified, per.active, per.paid,
           (SELECT count(DISTINCT mt.id) FROM mt WHERE mt.country = per.country) AS matches,
           coalesce(rp.reports, 0) AS reports,
           (SELECT count(DISTINCT id) FROM mt) AS all_matches
      FROM per LEFT JOIN rp ON rp.country = per.country
     ORDER BY per.country`)) as unknown as Record<string, unknown>[];

  const n = (row: Record<string, unknown>, key: string): number => Number(row[key] ?? 0);
  const live = rows.filter(
    (row) =>
      n(row, 'signups') +
        n(row, 'verified') +
        n(row, 'active') +
        n(row, 'paid') +
        n(row, 'matches') +
        n(row, 'reports') >
      0,
  );
  const reportsRate = (reports: number, active: number): RateCell =>
    rateCell({ numerator: reports, denominator: active, denominatorMembers: active, per: 1000 });
  const marketRows: MarketRow[] = live.map((row) => ({
    country: String(row.country),
    signups: memberCell(n(row, 'signups')),
    verified: memberCell(n(row, 'verified')),
    matches: n(row, 'matches'),
    active: memberCell(n(row, 'active')),
    reportsPer1000Active: reportsRate(n(row, 'reports'), n(row, 'active')),
    paid: memberCell(n(row, 'paid')),
  }));
  const sum = (key: string): number => live.reduce((acc, row) => acc + n(row, key), 0);
  const column = <K extends keyof MarketRow>(key: K) =>
    marketRows.map((row) => row[key] as unknown as { suppressed: boolean });
  return {
    rows: marketRows,
    total: {
      signups: totalUnlessRevealing(column('signups'), memberCell(sum('signups'))),
      verified: totalUnlessRevealing(column('verified'), memberCell(sum('verified'))),
      matches: n(rows[0] ?? {}, 'all_matches'),
      active: totalUnlessRevealing(column('active'), memberCell(sum('active'))),
      reportsPer1000Active: totalUnlessRevealing(
        [...column('reportsPer1000Active'), ...column('active')],
        reportsRate(sum('reports'), sum('active')),
      ),
      paid: totalUnlessRevealing(column('paid'), memberCell(sum('paid'))),
    },
  };
};

import { sql } from 'drizzle-orm';
import { assertRange, type DayRange, type RateCell, cellRules } from './analytics-cells';
import { type AnalyticsScope, dayAfter, dayStart, memberScopeSql } from './analytics-scope';
import type { Tx } from './transactions';

// MOD-18-API-04 (P-0606; plan §3.5 registry, [ADM A34] "Matching health"): for the admin API
// (`app_admin_api`) only. Counts and rates; no member id leaves the read (rule 11).

export interface MatchingQuery {
  range: DayRange;
  scopes: readonly AnalyticsScope[];
  country?: string;
}

export interface MatchingHealth {
  matchRate: RateCell;
  maybeShare: RateCell;
  introStartRate: RateCell;
  introCompletion: RateCell;
  keepTalkingRate: RateCell;
  expiredIntroRate: RateCell;
}

/**
 * The matching-health rates over `range` (UTC days). A reaction belongs to its actor; a match, and
 * its intro session, to both members, so it is in scope when either member is (a match across two
 * countries counts in each). Every numerator counts events (matches, sessions), so each rate
 * follows the denominator rule only: suppressed when the members behind its denominator number 1–9.
 *
 * - `match_rate`: matches created ÷ Like and Somewhat reactions sent, both in the range
 *   (coordinator, 16 Dec 2026: same-range, not cohort-linked); denominator members: the actors.
 * - `maybe_share`: `kind = 'maybe'` ÷ all matches created; denominator members: the matched
 *   members in scope.
 * - `intro_start_rate`: those matches' sessions with `started_at` ÷ the matches.
 * - `intro_completion`: started sessions with `status IN ('ended','decided')` ÷ started; members:
 *   the started sessions' members in scope.
 * - `keep_talking_rate`: `outcome = 'both_keep'` ÷ sessions with both decisions (`status =
 *   'decided'`); members: those sessions' members in scope.
 * - `expired_intro_rate`: `outcome = 'expired'` ÷ the matches.
 */
export const matchingHealth = async (tx: Tx, query: MatchingQuery): Promise<MatchingHealth> => {
  assertRange(query.range);
  const from = dayStart(query.range.from);
  const to = dayAfter(query.range.to);
  const { rateCell } = await cellRules(tx);
  const [row] = (await tx.execute(sql`
    WITH s AS (
      SELECT u.id FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE ${memberScopeSql(query.scopes)}
         ${query.country ? sql`AND coalesce(u.country::text, 'ZZ') = ${query.country}` : sql``}
    ),
    rx AS (
      SELECT r.actor_id FROM reactions r JOIN s ON s.id = r.actor_id
       WHERE r.kind IN ('like', 'somewhat') AND r.created_at >= ${from} AND r.created_at < ${to}
    ),
    mt AS (
      SELECT x.id, x.kind, x.user_a, x.user_b FROM matches x
       WHERE x.created_at >= ${from} AND x.created_at < ${to}
         AND (x.user_a IN (SELECT id FROM s) OR x.user_b IN (SELECT id FROM s))
    ),
    se AS (
      SELECT i.match_id, i.started_at, i.status::text AS status, i.outcome, mt.user_a, mt.user_b
        FROM intro_sessions i JOIN mt ON mt.id = i.match_id
    ),
    pairs AS (
      SELECT 'match' AS part, v.id FROM mt
        CROSS JOIN LATERAL (VALUES (mt.user_a), (mt.user_b)) v(id)
      UNION ALL
      SELECT 'started', v.id FROM se
        CROSS JOIN LATERAL (VALUES (se.user_a), (se.user_b)) v(id) WHERE se.started_at IS NOT NULL
      UNION ALL
      SELECT 'decided', v.id FROM se
        CROSS JOIN LATERAL (VALUES (se.user_a), (se.user_b)) v(id) WHERE se.status = 'decided'
    )
    SELECT
      (SELECT count(*) FROM rx) AS reactions,
      (SELECT count(DISTINCT actor_id) FROM rx) AS reaction_members,
      (SELECT count(*) FROM mt) AS matches,
      (SELECT count(*) FROM mt WHERE kind = 'maybe') AS maybes,
      (SELECT count(DISTINCT id) FROM pairs
        WHERE part = 'match' AND id IN (SELECT id FROM s)) AS match_members,
      (SELECT count(*) FROM se WHERE started_at IS NOT NULL) AS started,
      (SELECT count(DISTINCT id) FROM pairs
        WHERE part = 'started' AND id IN (SELECT id FROM s)) AS started_members,
      (SELECT count(*) FROM se WHERE started_at IS NOT NULL
          AND status IN ('ended', 'decided')) AS completed,
      (SELECT count(*) FROM se WHERE status = 'decided') AS decided,
      (SELECT count(DISTINCT id) FROM pairs
        WHERE part = 'decided' AND id IN (SELECT id FROM s)) AS decided_members,
      (SELECT count(*) FROM se WHERE status = 'decided' AND outcome = 'both_keep') AS kept,
      (SELECT count(*) FROM se WHERE outcome = 'expired') AS expired`)) as unknown as Record<
    string,
    unknown
  >[];
  const n = (key: string): number => Number(row?.[key] ?? 0);
  const matches = n('matches');
  return {
    matchRate: rateCell({
      numerator: matches,
      denominator: n('reactions'),
      denominatorMembers: n('reaction_members'),
    }),
    maybeShare: rateCell({
      numerator: n('maybes'),
      denominator: matches,
      denominatorMembers: n('match_members'),
    }),
    introStartRate: rateCell({
      numerator: n('started'),
      denominator: matches,
      denominatorMembers: n('match_members'),
    }),
    introCompletion: rateCell({
      numerator: n('completed'),
      denominator: n('started'),
      denominatorMembers: n('started_members'),
    }),
    keepTalkingRate: rateCell({
      numerator: n('kept'),
      denominator: n('decided'),
      denominatorMembers: n('decided_members'),
    }),
    expiredIntroRate: rateCell({
      numerator: n('expired'),
      denominator: matches,
      denominatorMembers: n('match_members'),
    }),
  };
};

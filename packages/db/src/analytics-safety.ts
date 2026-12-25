import { sql } from 'drizzle-orm';
import {
  assertRange,
  type DayRange,
  type MemberCell,
  type RateCell,
  cellRules,
} from './analytics-cells';
import { type AnalyticsScope, dayAfter, dayStart, memberScopeSql } from './analytics-scope';
import type { Tx } from './transactions';

// MOD-18-API-04 (P-0606; plan §3.5 registry, [ADM A34] "Safety KPIs"): for the admin API
// (`app_admin_api`) only. Counts and rates only (coordinator, 16 Dec 2026): no report text, no
// member id, no reason note leaves the read.

export interface SafetyQuery {
  range: DayRange;
  scopes: readonly AnalyticsScope[];
  country?: string;
}

export interface SafetyKpis {
  /**
   * Members in scope whose `users.last_active_at` falls in the range: the "active" base of the
   * per-1,000 rates (DEC-046 (a); operational, not consent-gated). It is each member's latest
   * activity, so a range ending in the past undercounts members active then and again since.
   */
  activeMembers: MemberCell;
  reportsPer1000Active: RateCell;
  fakeOrScamReportsPer1000Active: RateCell;
  reportSlaCompliance: RateCell;
  underOneHourCompliance: RateCell;
  /** Median seconds from creation to acknowledgement; null when suppressed or none acknowledged. */
  escalationAcknowledge: {
    medianSeconds: number | null;
    acknowledged: number;
    open: number;
    suppressed: boolean;
  };
  blocksPer1000Active: RateCell;
  restrictionRate: RateCell;
  appealOverturnRate: RateCell;
}

/**
 * The safety KPIs over `range` (UTC days). Scope and country place a row by its member: a report
 * by the member reported (`reports.reported_user_id`; a report with none is in no member's scope),
 * a block by the blocker, a restriction, appeal or escalation by its member.
 *
 * - Active: members in scope whose `users.last_active_at` is in the range: operational data, not
 *   analytics, so members who refuse analytics count too (DEC-046 (a), the owner's answer; P-0958,
 *   GAP-MOD18-07, replacing the events count P-0606 used). It is the latest activity only: exact
 *   for a range ending now, an undercount for one ending in the past.
 * - `reports_per_1000`: reports created ÷ active × 1,000. `fake_or_scam_per_1000`: those with
 *   `reason_key IN ('fake','money')` (registry Recommendation).
 * - `report_sla`: reports created in the range and resolved, `resolved_at < sla_due_at` ÷ resolved;
 *   members: the reported members of the resolved reports.
 * - `under_1h`: reports whose reason has `human_within_1h`, first actioned within 60 minutes ÷ such
 *   reports. First action = the earliest `moderation_actions.created_at` for `reports.case_id`
 *   (registry Recommendation); a report with no action is not within.
 * - `escalation_ack`: the median of `acknowledged_at − created_at` over escalations created in the
 *   range and acknowledged (coordinator); `open` counts those created and not acknowledged.
 *   Suppressed when the acknowledged escalations' members number 1–9.
 * - `blocks_per_1000`: blocks created ÷ active × 1,000.
 * - `restriction_rate`: members with a new `account_restrictions` row ÷ active (a count of
 *   members: 1–9 suppressed).
 * - `appeal_overturn`: appeals decided in the range, `overturned` ÷ (`upheld` + `overturned`); the
 *   members overturned are a count of members.
 *
 * Event numerators (reports, blocks) follow the denominator rule only.
 */
export const safetyKpis = async (tx: Tx, query: SafetyQuery): Promise<SafetyKpis> => {
  assertRange(query.range);
  const from = dayStart(query.range.from);
  const to = dayAfter(query.range.to);
  const { memberCell, rateCell, isSmall } = await cellRules(tx);
  const [row] = (await tx.execute(sql`
    WITH s AS (
      SELECT u.id FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE ${memberScopeSql(query.scopes)}
         ${query.country ? sql`AND coalesce(u.country::text, 'ZZ') = ${query.country}` : sql``}
    ),
    rp AS (
      SELECT r.reported_user_id AS member, r.reason_key, r.sla_due_at, r.resolved_at, r.case_id,
             r.created_at, rr.human_within_1h
        FROM reports r JOIN s ON s.id = r.reported_user_id
        LEFT JOIN report_reasons rr ON rr.key = r.reason_key
       WHERE r.created_at >= ${from} AND r.created_at < ${to}
    ),
    h1 AS (
      SELECT rp.member,
             coalesce((SELECT min(a.created_at) FROM moderation_actions a WHERE a.case_id = rp.case_id)
                        <= rp.created_at + make_interval(mins => 60), false) AS within
        FROM rp WHERE rp.human_within_1h
    ),
    es AS (
      SELECT e.user_id, e.created_at, e.acknowledged_at FROM safety_escalations e
        JOIN s ON s.id = e.user_id
       WHERE e.created_at >= ${from} AND e.created_at < ${to}
    ),
    ap AS (
      SELECT a.user_id, a.status::text AS status FROM appeals a JOIN s ON s.id = a.user_id
       WHERE a.decided_at >= ${from} AND a.decided_at < ${to} AND a.status IN ('upheld', 'overturned')
    )
    SELECT
      (SELECT count(*) FROM users u JOIN s ON s.id = u.id
        WHERE u.last_active_at >= ${from} AND u.last_active_at < ${to}) AS active,
      (SELECT count(*) FROM rp) AS reports,
      (SELECT count(*) FROM rp WHERE reason_key IN ('fake', 'money')) AS fake_scam,
      (SELECT count(*) FROM rp WHERE resolved_at IS NOT NULL) AS resolved,
      (SELECT count(DISTINCT member) FROM rp WHERE resolved_at IS NOT NULL) AS resolved_members,
      (SELECT count(*) FROM rp WHERE resolved_at < sla_due_at) AS within_sla,
      (SELECT count(*) FROM h1) AS h1,
      (SELECT count(DISTINCT member) FROM h1) AS h1_members,
      (SELECT count(*) FROM h1 WHERE within) AS h1_within,
      (SELECT percentile_cont(0.5) WITHIN GROUP (
         ORDER BY extract(epoch FROM acknowledged_at - created_at))
         FROM es WHERE acknowledged_at IS NOT NULL) AS ack_median,
      (SELECT count(*) FROM es WHERE acknowledged_at IS NOT NULL) AS acknowledged,
      (SELECT count(DISTINCT user_id) FROM es WHERE acknowledged_at IS NOT NULL) AS ack_members,
      (SELECT count(*) FROM es WHERE acknowledged_at IS NULL) AS open,
      (SELECT count(*) FROM blocks b JOIN s ON s.id = b.blocker_id
        WHERE b.created_at >= ${from} AND b.created_at < ${to}) AS blocks,
      (SELECT count(DISTINCT x.user_id) FROM account_restrictions x JOIN s ON s.id = x.user_id
        WHERE x.created_at >= ${from} AND x.created_at < ${to}) AS restricted,
      (SELECT count(*) FROM ap) AS appeals_decided,
      (SELECT count(DISTINCT user_id) FROM ap) AS appeal_members,
      (SELECT count(*) FROM ap WHERE status = 'overturned') AS overturned,
      (SELECT count(DISTINCT user_id) FROM ap WHERE status = 'overturned') AS overturned_members`)) as unknown as Record<
    string,
    unknown
  >[];
  const n = (key: string): number => Number(row?.[key] ?? 0);
  const active = n('active');
  const perActive = (numerator: number): RateCell =>
    rateCell({ numerator, denominator: active, denominatorMembers: active, per: 1000 });
  const ackMembers = n('ack_members');
  const ackSuppressed = isSmall(ackMembers);
  return {
    activeMembers: memberCell(active),
    reportsPer1000Active: perActive(n('reports')),
    fakeOrScamReportsPer1000Active: perActive(n('fake_scam')),
    reportSlaCompliance: rateCell({
      numerator: n('within_sla'),
      denominator: n('resolved'),
      denominatorMembers: n('resolved_members'),
    }),
    underOneHourCompliance: rateCell({
      numerator: n('h1_within'),
      denominator: n('h1'),
      denominatorMembers: n('h1_members'),
    }),
    escalationAcknowledge: {
      medianSeconds: ackSuppressed || row?.ack_median == null ? null : Number(row.ack_median),
      acknowledged: n('acknowledged'),
      open: n('open'),
      suppressed: ackSuppressed,
    },
    blocksPer1000Active: perActive(n('blocks')),
    restrictionRate: rateCell({
      numerator: n('restricted'),
      denominator: active,
      denominatorMembers: active,
      numeratorMembers: n('restricted'),
    }),
    appealOverturnRate: rateCell({
      numerator: n('overturned'),
      denominator: n('appeals_decided'),
      denominatorMembers: n('appeal_members'),
      numeratorMembers: n('overturned_members'),
    }),
  };
};

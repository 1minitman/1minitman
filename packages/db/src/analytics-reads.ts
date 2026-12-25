import { type SQL, sql } from 'drizzle-orm';
import {
  assertRange,
  type DayRange,
  type MemberCell,
  cellRules,
  mauWindowDays,
} from './analytics-cells';
import type { Tx } from './transactions';

export type { DayRange } from './analytics-cells';

// MOD-18-DB-02 (P-0596; plan §3.1, §3.5 metric registry): the view- and table-backed metric reads,
// one function per registry metric id, for the admin API (`app_admin_api`) only. They read the
// materialized views as `stats.refresh` last left them (never refreshing at request time) and
// the aggregate tables. The domain-table metrics (funnel, retention, matching, safety, badge,
// paid) are MOD-18-API-04's (coordinator, 16 Dec 2026). Dates are ISO `YYYY-MM-DD`, both ends
// inclusive; a `country` narrows to one ISO 3166-1 alpha-2 code (`ZZ`: no profile country).

const n = (value: unknown): number => Number(value ?? 0);

/** The A33 overview totals over a range (`mv_admin_daily_kpis`): one figure per tile. */
export interface OverviewTotals {
  signups: number;
  onboardingCompleted: number;
  verified: number;
  matches: number;
  maybeMatches: number;
  introsStarted: number;
  chatsOpened: number;
  reports: number;
  grossUsdCents: number;
  messagesSent: number;
  introsCompleted: number;
}

/** Metric ids `signup`, `onboarded`, `verified`, `matches`, `maybe_matches`, …: the overview tiles. */
export const overviewTotals = async (tx: Tx, range: DayRange): Promise<OverviewTotals> => {
  const [row] = (await tx.execute(sql`
    SELECT sum(signups) AS signups, sum(onboarding_completed) AS onboarding_completed,
           sum(verified) AS verified, sum(matches) AS matches, sum(maybe_matches) AS maybe_matches,
           sum(intros_started) AS intros_started, sum(chats_opened) AS chats_opened,
           sum(reports) AS reports, sum(gross_usd_cents) AS gross_usd_cents,
           sum(messages_sent) AS messages_sent, sum(intros_completed) AS intros_completed
      FROM mv_admin_daily_kpis
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date`)) as unknown as Record<
    string,
    unknown
  >[];
  return {
    signups: n(row?.signups),
    onboardingCompleted: n(row?.onboarding_completed),
    verified: n(row?.verified),
    matches: n(row?.matches),
    maybeMatches: n(row?.maybe_matches),
    introsStarted: n(row?.intros_started),
    chatsOpened: n(row?.chats_opened),
    reports: n(row?.reports),
    grossUsdCents: n(row?.gross_usd_cents),
    messagesSent: n(row?.messages_sent),
    introsCompleted: n(row?.intros_completed),
  };
};

/**
 * The overview for one member country (`mv_admin_daily_kpis_by_country`; the admin's scope).
 * Sign-ups and verified count members, so they are member cells (rule 12; P-0606); the rest count
 * events (matches, messages, intros, reports, cents) and are shown as counted.
 */
export interface CountryTotals {
  signups: MemberCell;
  verified: MemberCell;
  matches: number;
  messagesSent: number;
  introsCompleted: number;
  reports: number;
  grossUsdCents: number;
}

export const overviewForCountry = async (
  tx: Tx,
  range: DayRange,
  country: string,
): Promise<CountryTotals> => {
  const { memberCell } = await cellRules(tx);
  const [row] = (await tx.execute(sql`
    SELECT sum(signups) AS signups, sum(verified) AS verified, sum(matches) AS matches,
           sum(messages_sent) AS messages_sent, sum(intros_completed) AS intros_completed,
           sum(reports) AS reports, sum(gross_usd_cents) AS gross_usd_cents
      FROM mv_admin_daily_kpis_by_country
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date AND country = ${country}`)) as unknown as Record<
    string,
    unknown
  >[];
  return {
    signups: memberCell(n(row?.signups)),
    verified: memberCell(n(row?.verified)),
    matches: n(row?.matches),
    messagesSent: n(row?.messages_sent),
    introsCompleted: n(row?.intros_completed),
    reports: n(row?.reports),
    grossUsdCents: n(row?.gross_usd_cents),
  };
};

/**
 * The `dau` statement: distinct members with an event per UTC day in `range` (`analytics_events`;
 * only members who allow analytics have events), optionally in one member country. Bounded by
 * `range` on `occurred_at`, the partition key, so the plan reads only the months it touches.
 * Exported for the plan check; callers use `dailyActiveMembers`.
 */
export const dailyActiveQuery = (range: DayRange, country?: string): SQL => sql`
  SELECT (occurred_at AT TIME ZONE 'UTC')::date::text AS day, count(DISTINCT user_id) AS members
    FROM analytics_events
   WHERE user_id IS NOT NULL
     AND occurred_at >= ${range.from}::date::timestamp AT TIME ZONE 'UTC'
     AND occurred_at < (${range.to}::date + 1)::timestamp AT TIME ZONE 'UTC'
     ${country ? sql`AND country = ${country}` : sql``}
   GROUP BY 1 ORDER BY 1`;

/**
 * Metric `dau` (coordinator, 16 Dec 2026): distinct members with an event per UTC day, in all
 * countries or one. A member active on two platforms in a day counts once. Read from
 * `analytics_events`, not the view, whose rows are per platform. Days without events are absent.
 * Each count is a member cell (rule 12: 1–9 suppressed). At most 90 days (rule 15).
 */
export const dailyActiveMembers = async (
  tx: Tx,
  range: DayRange,
  country?: string,
): Promise<{ day: string; activeMembers: MemberCell }[]> => {
  assertRange(range);
  const { memberCell } = await cellRules(tx);
  const rows = (await tx.execute(dailyActiveQuery(range, country))) as unknown as {
    day: string;
    members: unknown;
  }[];
  return rows.map((r) => ({ day: r.day, activeMembers: memberCell(n(r.members)) }));
};

/**
 * The `dau` series per platform (`mv_active_users_daily`, as `stats.refresh` last left it), for
 * one country. Each row is distinct within its platform, so a member active on two platforms in a
 * day is in both rows: the rows of a day may sum to more than its `dau` total. Member cells (rule
 * 12). The API shows no `dau` total beside this series where a row is suppressed and the total
 * would reveal it (rule 12; MOD-18-API-04).
 */
export const dailyActiveByPlatform = async (
  tx: Tx,
  range: DayRange,
  country: string,
): Promise<{ day: string; platform: string; activeMembers: MemberCell }[]> => {
  assertRange(range);
  const { memberCell } = await cellRules(tx);
  const rows = (await tx.execute(sql`
    SELECT day::text AS day, platform, active_members
      FROM mv_active_users_daily
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date AND country = ${country}
     ORDER BY day, platform`)) as unknown as {
    day: string;
    platform: string;
    active_members: unknown;
  }[];
  return rows.map((r) => ({
    day: r.day,
    platform: r.platform,
    activeMembers: memberCell(n(r.active_members)),
  }));
};

/**
 * Metric `mau`: distinct members with an event in the 30 UTC days ending `day` (`analytics_events`;
 * only members who allow analytics have events). Distinct over the window, so not a sum of days. A
 * member cell (rule 12).
 */
export const monthlyActiveMembers = async (
  tx: Tx,
  day: string,
  country?: string,
): Promise<MemberCell> => {
  const days = await mauWindowDays(tx);
  const { memberCell } = await cellRules(tx);
  const [row] = (await tx.execute(sql`
    SELECT count(DISTINCT user_id) AS members FROM analytics_events
     WHERE user_id IS NOT NULL
       AND occurred_at >= (${day}::date - ${days - 1}::int)::timestamp AT TIME ZONE 'UTC'
       AND occurred_at < (${day}::date + 1)::timestamp AT TIME ZONE 'UTC'
       ${country ? sql`AND country = ${country}` : sql``}`)) as unknown as { members: unknown }[];
  return memberCell(n(row?.members));
};

/** Metric `moderation_sla`: open and overdue cases per case kind (`mv_moderation_sla`). */
export const moderationQueues = async (
  tx: Tx,
): Promise<{ kind: string; openCases: number; overdue: number }[]> => {
  const rows = (await tx.execute(sql`
    SELECT kind::text AS kind, open_cases, overdue FROM mv_moderation_sla ORDER BY kind`)) as unknown as {
    kind: string;
    open_cases: unknown;
    overdue: unknown;
  }[];
  return rows.map((r) => ({ kind: r.kind, openCases: n(r.open_cases), overdue: n(r.overdue) }));
};

/** The revenue of one member country over a range: either shown whole or suppressed whole. */
export type CountryRevenue =
  | {
      paidCount: MemberCell;
      grossUsdCents: number;
      refundsUsdCents: number;
      netUsdCents: number;
    }
  | { paidCount: MemberCell; grossUsdCents: null; refundsUsdCents: null; netUsdCents: null };

/**
 * Metric `revenue`: production revenue over a range for one member country (`mv_revenue_daily`).
 * `paidCount` is the view's `paid_count` (succeeded purchase, renewal, upgrade and trial-conversion
 * transactions). Transactions in a country map nearly one to one onto members, so it is treated as
 * a count of members (coordinator, 16 Dec 2026, P-0606): 1–9 is suppressed, and with it the cell's
 * amounts, which would otherwise show one member's spend.
 */
export const revenueForCountry = async (
  tx: Tx,
  range: DayRange,
  country: string,
): Promise<CountryRevenue> => {
  const { memberCell } = await cellRules(tx);
  const [row] = (await tx.execute(sql`
    SELECT sum(paid_count) AS paid, sum(gross_usd_cents) AS gross, sum(refunds_usd_cents) AS refunds
      FROM mv_revenue_daily
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date AND country = ${country}`)) as unknown as Record<
    string,
    unknown
  >[];
  const gross = n(row?.gross);
  const refunds = n(row?.refunds);
  const paidCount = memberCell(n(row?.paid));
  if (paidCount.suppressed) {
    return { paidCount, grossUsdCents: null, refundsUsdCents: null, netUsdCents: null };
  }
  return {
    paidCount,
    grossUsdCents: gross,
    refundsUsdCents: refunds,
    netUsdCents: gross - refunds,
  };
};

/** Metric `install`: store-reported installs (`store_installs_daily`), never joined to a member. */
export const installs = async (
  tx: Tx,
  range: DayRange,
  filter: { country?: string; platform?: 'ios' | 'android' } = {},
): Promise<number> => {
  const [row] = (await tx.execute(sql`
    SELECT sum(installs) AS installs FROM store_installs_daily
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date
       ${filter.country ? sql`AND country = ${filter.country}` : sql``}
       ${filter.platform ? sql`AND platform = ${filter.platform}::platform_t` : sql``}`)) as unknown as {
    installs: unknown;
  }[];
  return n(row?.installs);
};

/** Metrics `store_click_through` and `qr_scan` (`web_redirects_daily`, [WEB §1.4]). */
export const webRedirects = async (
  tx: Tx,
  range: DayRange,
  country?: string,
): Promise<{ storeRedirects: Record<string, number>; qrScans: number }> => {
  const rows = (await tx.execute(sql`
    SELECT event, store, sum(hits) AS hits FROM web_redirects_daily
     WHERE day BETWEEN ${range.from}::date AND ${range.to}::date
       ${country ? sql`AND country = ${country}` : sql``}
     GROUP BY event, store`)) as unknown as { event: string; store: string; hits: unknown }[];
  const storeRedirects: Record<string, number> = {};
  let qrScans = 0;
  for (const r of rows) {
    if (r.event === 'qr_scan') qrScans += n(r.hits);
    else storeRedirects[r.store] = (storeRedirects[r.store] ?? 0) + n(r.hits);
  }
  return { storeRedirects, qrScans };
};

/** Metrics `usability.sus`, `.trust`, `.task_success`, `.per_task` (A35; `v_research_summary`). */
export interface UsabilityScorecard {
  sessions: number;
  meanSus: number | null;
  targetSus: number;
  meanTrust: number | null;
  targetTrust: number;
  taskSuccessRate: number | null;
  targetTaskSuccess: number;
  perTask: { taskNo: number; title: string; attempts: number; successes: number }[];
}

export const usabilityScorecard = async (
  tx: Tx,
  studyCode: string,
): Promise<UsabilityScorecard | null> => {
  const [s] = (await tx.execute(sql`
    SELECT study_id, sessions, mean_sus, target_sus, mean_trust, target_trust, task_success_rate,
           target_task_success
      FROM v_research_summary WHERE code = ${studyCode}`)) as unknown as Record<string, unknown>[];
  if (!s) return null;
  const tasks = (await tx.execute(sql`
    SELECT t.task_no, t.title, count(r.session_id) AS attempts,
           count(r.session_id) FILTER (WHERE r.outcome = 'success' AND NOT r.critical_error)
             AS successes
      FROM research_tasks t LEFT JOIN research_task_results r ON r.task_id = t.id
     WHERE t.study_id = ${s.study_id as string}::uuid
     GROUP BY t.task_no, t.title ORDER BY t.task_no`)) as unknown as {
    task_no: number;
    title: string;
    attempts: unknown;
    successes: unknown;
  }[];
  const orNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    sessions: n(s.sessions),
    meanSus: orNull(s.mean_sus),
    targetSus: n(s.target_sus),
    meanTrust: orNull(s.mean_trust),
    targetTrust: n(s.target_trust),
    taskSuccessRate: orNull(s.task_success_rate),
    targetTaskSuccess: n(s.target_task_success),
    perTask: tasks.map((t) => ({
      taskNo: Number(t.task_no),
      title: t.title,
      attempts: n(t.attempts),
      successes: n(t.successes),
    })),
  };
};

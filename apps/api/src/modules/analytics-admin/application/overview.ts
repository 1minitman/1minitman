import type {
  AdminOverview,
  AdminOverviewChart,
  AdminOverviewPoint,
  AdminOverviewQuery,
  AdminOverviewTile,
  MetricId,
} from '@1minitman/contracts';
import {
  cellRules,
  dailyActiveSeries,
  kpiSeries,
  moderationTotals,
  monthlyActiveCount,
  openDisputes,
  overviewRangesDays,
  revenueSeries,
  roleDriftCount,
  SMALL_CELL,
  viewsRefreshedAt,
  type KpiPoint,
  type RevenuePoint,
  type Tx,
} from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import type { Scope } from '../../admin-access';

// The A33 overview (MOD-18-API-03, P-0970, TRX-745; MOD-18 plan §3.2, §4.3 rules 12–17; [ADM A33];
// coordinator rulings of 24 Dec 2026). Each tile is built only when the admin holds its permission
// (rule 13: absent, never zeroed), in that permission's scope:
//   * growth tiles and the sign-ups chart, `analytics.read`: all markets for a global grant, else
//     the member countries of the admin's country grants (a city, queue or own grant names no
//     country, so those tiles show "All markets only"); `country` narrows within that scope;
//   * queue tiles, live, each in the scope of its queue's read permission, counted by the queue's
//     own store as its list counts them; moderation SLA reads `mv_moderation_sla`, which has no
//     country, so it is global only;
//   * revenue tiles and chart, `analytics.read` held globally (as A23 reads it; no country);
//   * role drift, `roles.read` held globally; approvals waiting for me, `approvals.decide`.
// Counts of members are summed raw and suppressed after (rule 12), so no sum is built from "<10"
// parts. A period tile's comparison is the previous period of the same length, null when it starts
// before the views' 90 days.

export const OVERVIEW_PERMISSIONS = [
  'analytics.read',
  'badges.review',
  'reports.read',
  'cases.read',
  'safety.escalations',
  'roles.read',
  'approvals.decide',
] as const;

/** Runs one read in a transaction it owns (the adapter's `readOnlyReader`). */
export type OverviewReader = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

type QueueCount = { open: number; overdue: number | null };
type QueueCounter = (actor: { adminId: string; scopes: Scope[] }) => Promise<QueueCount>;

export interface OverviewPorts {
  reader: OverviewReader;
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  queues: { badges: QueueCounter; reports: QueueCounter; escalations: QueueCounter };
  approvalsWaiting: (adminId: string) => Promise<number>;
  /** Today's UTC date (`YYYY-MM-DD`); tests fix it. */
  today?: () => string;
}

const VIEW_DAYS = 90;
const DAY_MS = 86_400_000;
const BLACK_BADGE = 'black_badge';

const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const spanDays = (from: string, to: string): number =>
  (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;

/**
 * Rule 12 at a threshold: `analytics.min_cell_size` (P-1001, TRX-777), read once per overview in
 * its transaction (`cellRules`). A count of members under it leaves as suppressed, with no value.
 */
const tilesAt = (minCell: number) => {
  const figure = (value: number, member: boolean) =>
    member && value > 0 && value < minCell
      ? { value: null, suppressed: true }
      : { value, suppressed: false };

  const point = (start: string, value: number, member: boolean): AdminOverviewPoint => ({
    start,
    ...figure(value, member),
  });

  /** A period tile over a series: its total, the previous period's, one point per bucket. */
  const periodTile = <P extends { start: string }>(
    id: MetricId,
    link: string,
    asOf: string | null,
    member: boolean,
    pick: (p: P) => number,
    series: readonly P[],
    previous: readonly P[] | null,
  ): AdminOverviewTile => {
    const total = series.reduce((sum, p) => sum + pick(p), 0);
    return {
      id,
      definition_id: id,
      ...figure(total, member),
      overdue: null,
      comparison: previous
        ? figure(
            previous.reduce((sum, p) => sum + pick(p), 0),
            member,
          )
        : null,
      series: series.map((p) => point(p.start, pick(p), member)),
      as_of: asOf,
      link,
      all_markets_only: false,
    };
  };
  return { figure, point, periodTile };
};

/** Rule 12 for a figure at the coded threshold (10), for callers outside an overview read. */
export const figure = tilesAt(SMALL_CELL).figure;

const hasGlobal = (scopes: readonly Scope[]) => scopes.some((s) => s.kind === 'global');

const LINKS = {
  growth: '/analytics',
  verifications_pending: '/safety/badges',
  reports_open: '/safety/reports',
  moderation_sla: '/safety/cases',
  escalations_open: '/safety/desk',
  revenue: '/revenue/reports',
  disputes_open: '/revenue/disputes',
  role_drift: '/revenue/drift',
  approvals_waiting: '/access/approvals',
} as const;

const marketsOnly = (id: MetricId, link: string, asOf: string | null): AdminOverviewTile => ({
  id,
  definition_id: id,
  value: null,
  suppressed: false,
  overdue: null,
  comparison: null,
  series: null,
  as_of: asOf,
  link,
  all_markets_only: true,
});

const liveTile = (id: MetricId, link: string, count: QueueCount): AdminOverviewTile => ({
  id,
  definition_id: id,
  value: count.open,
  suppressed: false,
  overdue: count.overdue,
  comparison: null,
  series: null,
  as_of: null,
  link,
  all_markets_only: false,
});

/** Revenue summed per bucket over the products `keep` selects. */
const revenueBy = (
  rows: readonly RevenuePoint[],
  keep: (r: RevenuePoint) => boolean,
): { start: string; gross: number; refunds: number }[] => {
  const buckets = new Map<string, { start: string; gross: number; refunds: number }>();
  for (const r of rows) {
    if (!keep(r)) continue;
    const b = buckets.get(r.start) ?? { start: r.start, gross: 0, refunds: 0 };
    b.gross += r.grossUsdCents;
    b.refunds += r.refundsUsdCents;
    buckets.set(r.start, b);
  }
  return [...buckets.values()].sort((a, b) => a.start.localeCompare(b.start));
};

export const buildOverview = async (
  ports: OverviewPorts,
  adminId: string,
  query: AdminOverviewQuery,
): Promise<AdminOverview> => {
  const scopes = Object.fromEntries(
    await Promise.all(
      OVERVIEW_PERMISSIONS.map(async (p) => [p, await ports.scopesOf(adminId, p)] as const),
    ),
  ) as Record<(typeof OVERVIEW_PERMISSIONS)[number], Scope[]>;
  const read = scopes['analytics.read'];
  const globalRead = hasGlobal(read);

  // Rule 13: the member countries the admin's analytics.read covers (null: every market).
  let countries: string[] | null = globalRead
    ? null
    : read.flatMap((s) => (s.kind === 'country' && s.value ? [s.value] : []));
  if (query.country && read.length > 0) {
    if (countries !== null && !countries.includes(query.country)) {
      throw new ProblemError('not_found');
    }
    countries = [query.country];
  }

  const range = { from: query.from, to: query.to };
  const length = spanDays(query.from, query.to);
  const previous = { from: addDays(query.from, -length), to: addDays(query.from, -1) };
  const today = ports.today?.() ?? new Date().toISOString().slice(0, 10);
  const comparable = previous.from >= addDays(today, -(VIEW_DAYS - 1));

  const tiles: AdminOverviewTile[] = [];
  const charts: AdminOverviewChart[] = [];

  await ports.reader(async (tx) => {
    const { figure, point, periodTile } = tilesAt((await cellRules(tx)).minCell);
    const kpiView = countries === null ? 'mv_admin_daily_kpis' : 'mv_admin_daily_kpis_by_country';
    const refreshed = await viewsRefreshedAt(tx, [
      kpiView,
      'mv_revenue_daily',
      'mv_moderation_sla',
    ]);
    const asOf = (view: string) => refreshed.get(view) ?? null;

    if (read.length > 0) {
      const link = LINKS.growth;
      const kpiAsOf = asOf(kpiView);
      if (countries !== null && countries.length === 0) {
        for (const id of [
          'signup',
          'onboarded',
          'verified',
          'dau',
          'mau',
          'matches',
          'maybe_matches',
          'intros_started',
          'intros_completed',
          'messages_sent',
        ] as const) {
          tiles.push(marketsOnly(id, link, id === 'dau' || id === 'mau' ? null : kpiAsOf));
        }
        charts.push({
          id: 'signups_vs_verified',
          definition_ids: ['signup', 'verified'],
          as_of: kpiAsOf,
          all_markets_only: true,
          lines: [],
        });
      } else {
        const now = await kpiSeries(tx, range, query.interval, countries);
        const before = comparable ? await kpiSeries(tx, previous, query.interval, countries) : null;
        // The by-country view has no onboarding or intros-started figure: those two are built
        // only from the all-markets view, and show "All markets only" otherwise.
        const kpi = (id: MetricId, member: boolean, pick: (p: KpiPoint) => number | null) =>
          periodTile(id, link, kpiAsOf, member, (p: KpiPoint) => pick(p) ?? 0, now, before);
        const byCountry = countries !== null;
        tiles.push(kpi('signup', true, (p) => p.signups));
        tiles.push(
          byCountry
            ? marketsOnly('onboarded', link, kpiAsOf)
            : kpi('onboarded', true, (p) => p.onboardingCompleted),
        );
        tiles.push(kpi('verified', true, (p) => p.verified));

        // DAU: the range's last day; the series per day (a week of days has no single DAU).
        const daily = await dailyActiveSeries(tx, range, countries);
        const onDay = (rows: { start: string; members: number }[], day: string) =>
          rows.find((r) => r.start === day)?.members ?? 0;
        const dayBefore = addDays(query.from, -1);
        const prior = await dailyActiveSeries(tx, { from: dayBefore, to: dayBefore }, countries);
        tiles.push({
          id: 'dau',
          definition_id: 'dau',
          ...figure(onDay(daily, query.to), true),
          overdue: null,
          comparison: figure(onDay(prior, dayBefore), true),
          series:
            query.interval === 'day' ? daily.map((r) => point(r.start, r.members, true)) : null,
          as_of: null,
          link,
          all_markets_only: false,
        });
        // MAU (rule 14): distinct over the 30 days ending the range's last day.
        tiles.push({
          id: 'mau',
          definition_id: 'mau',
          ...figure(await monthlyActiveCount(tx, query.to, countries), true),
          overdue: null,
          comparison: figure(await monthlyActiveCount(tx, dayBefore, countries), true),
          series: null,
          as_of: null,
          link,
          all_markets_only: false,
        });
        tiles.push(kpi('matches', false, (p) => p.matches));
        tiles.push(kpi('maybe_matches', false, (p) => p.maybeMatches));
        tiles.push(
          byCountry
            ? marketsOnly('intros_started', link, kpiAsOf)
            : kpi('intros_started', false, (p) => p.introsStarted),
        );
        tiles.push(kpi('intros_completed', false, (p) => p.introsCompleted));
        tiles.push(kpi('messages_sent', false, (p) => p.messagesSent));
        charts.push({
          id: 'signups_vs_verified',
          definition_ids: ['signup', 'verified'],
          as_of: kpiAsOf,
          all_markets_only: false,
          lines: [
            { key: 'signup', points: now.map((p) => point(p.start, p.signups, true)) },
            { key: 'verified', points: now.map((p) => point(p.start, p.verified, true)) },
          ],
        });
      }
    }

    // Revenue: analytics.read held globally, as A23 reads it; no country dimension here.
    if (globalRead) {
      const link = LINKS.revenue;
      const revAsOf = asOf('mv_revenue_daily');
      if (query.country) {
        for (const id of ['gross_revenue', 'black_badge_fees', 'refunds'] as const) {
          tiles.push(marketsOnly(id, link, revAsOf));
        }
        charts.push({
          id: 'gross_revenue_by_product',
          definition_ids: ['gross_revenue'],
          as_of: revAsOf,
          all_markets_only: true,
          lines: [],
        });
      } else {
        const now = await revenueSeries(tx, range, query.interval);
        const before = comparable ? await revenueSeries(tx, previous, query.interval) : null;
        const all = (r: RevenuePoint) => r !== undefined;
        const badge = (r: RevenuePoint) => r.productCode === BLACK_BADGE;
        const tile = (id: MetricId, keep: (r: RevenuePoint) => boolean, refunds: boolean) =>
          periodTile(
            id,
            link,
            revAsOf,
            false,
            (p: { gross: number; refunds: number }) => (refunds ? p.refunds : p.gross),
            revenueBy(now, keep),
            before ? revenueBy(before, keep) : null,
          );
        tiles.push(tile('gross_revenue', all, false));
        tiles.push(tile('black_badge_fees', badge, false));
        tiles.push(tile('refunds', all, true));
        const products = [...new Set(now.map((r) => r.productCode))].sort();
        charts.push({
          id: 'gross_revenue_by_product',
          definition_ids: ['gross_revenue'],
          as_of: revAsOf,
          all_markets_only: false,
          lines: products.map((code) => ({
            key: code,
            points: now
              .filter((r) => r.productCode === code)
              .map((r) => point(r.start, r.grossUsdCents, false)),
          })),
        });
      }
      tiles.push(
        liveTile('disputes_open', LINKS.disputes_open, {
          open: await openDisputes(tx),
          overdue: null,
        }),
      );
    }

    if (scopes['cases.read'].length > 0) {
      tiles.push(
        hasGlobal(scopes['cases.read'])
          ? {
              ...liveTile('moderation_sla', LINKS.moderation_sla, await moderationTotals(tx)),
              as_of: asOf('mv_moderation_sla'),
            }
          : marketsOnly('moderation_sla', LINKS.moderation_sla, asOf('mv_moderation_sla')),
      );
    }
    if (hasGlobal(scopes['roles.read'])) {
      tiles.push(
        liveTile('role_drift', LINKS.role_drift, { open: await roleDriftCount(tx), overdue: null }),
      );
    }
  });

  // Live queues, each counted by its own store in its own permission's scope.
  const queue = async (
    id: MetricId,
    permission: (typeof OVERVIEW_PERMISSIONS)[number],
    count: QueueCounter,
    link: string,
  ) => {
    const held = scopes[permission];
    if (held.length > 0) tiles.push(liveTile(id, link, await count({ adminId, scopes: held })));
  };
  await queue(
    'verifications_pending',
    'badges.review',
    ports.queues.badges,
    LINKS.verifications_pending,
  );
  await queue('reports_open', 'reports.read', ports.queues.reports, LINKS.reports_open);
  await queue(
    'escalations_open',
    'safety.escalations',
    ports.queues.escalations,
    LINKS.escalations_open,
  );
  if (scopes['approvals.decide'].length > 0) {
    tiles.push(
      liveTile('approvals_waiting', LINKS.approvals_waiting, {
        open: await ports.approvalsWaiting(adminId),
        overdue: null,
      }),
    );
  }

  return {
    from: query.from,
    to: query.to,
    interval: query.interval,
    country: query.country ?? null,
    tiles,
    charts,
    // P-1348 (GAP-MOD18-05): the ranges A33 offers, read per request.
    range_options_days: await ports.reader((tx) => overviewRangesDays(tx)),
  };
};

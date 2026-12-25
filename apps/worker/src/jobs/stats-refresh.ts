import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import { errorLabel, type Logger } from '../platform/logger';

// MOD-18-WRK-01 (P-0654, TRX-435): `stats.refresh`, every five minutes (`worker_jobs.cron`,
// migration 0203). Each analytics view is refreshed at its own cadence (MOD-18 plan §4.2): a view
// is due when the run's minute falls on its boundary, so a run needs no state; a missed tick only
// makes a view wait for its next boundary. mv_revenue_daily has no stated cadence and takes the
// plan's recommended 15 minutes. `stats.refresh_minutes` sets a view's cadence (P-1001, GAP-MOD18-05). A run asked for from the
// jobs page carries the same empty payload as a scheduled one, so it refreshes the views due then.
//
// Each view is refreshed through `refresh_stats_view()` (0203: only the owner may REFRESH in
// PostgreSQL 16) in a transaction of its own, so one that fails is logged by its name and the
// others still run; the run then fails, and the queue retries it (a refresh is idempotent). A view
// whose refresh is still running from an earlier tick holds its advisory lock: this run skips it.

export const STATS_REFRESH_JOB = 'stats.refresh';

/** MOD-18 plan §4.2: each view and its cadence in minutes. */
export const STATS_VIEWS: readonly { view: string; everyMinutes: number }[] = [
  { view: 'mv_moderation_sla', everyMinutes: 5 },
  { view: 'mv_admin_daily_kpis', everyMinutes: 15 },
  { view: 'mv_admin_daily_kpis_by_country', everyMinutes: 15 },
  // No stated cadence: the plan's recommendation (GAP-MOD18-05).
  { view: 'mv_revenue_daily', everyMinutes: 15 },
  { view: 'mv_city_weekly_joins', everyMinutes: 60 },
  { view: 'mv_active_users_daily', everyMinutes: 60 },
];

/** The cron's own step: a view is due when the run's minute of the hour is on its boundary. */
const TICK_MINUTES = 5;

/** Cadences a view may take: on the 5-minute tick and dividing the hour, so boundaries stay put. */
export const STATS_CADENCES = [5, 10, 15, 20, 30, 60] as const;

/**
 * The views with their cadences from `stats.refresh_minutes` (P-1001, TRX-777; GAP-MOD18-05), read
 * when each run starts: `{ "<view>": minutes }`. A view the key leaves out, or gives a cadence not
 * in STATS_CADENCES, keeps its coded cadence; a view the key names that is not in STATS_VIEWS is
 * ignored (the views are a schema matter).
 */
export const statsViewsFromKey = (value: unknown): { view: string; everyMinutes: number }[] => {
  const given =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return STATS_VIEWS.map(({ view, everyMinutes }) => {
    const minutes = given[view];
    return {
      view,
      everyMinutes: (STATS_CADENCES as readonly unknown[]).includes(minutes)
        ? (minutes as number)
        : everyMinutes,
    };
  });
};

/** The views with their cadences as `stats.refresh_minutes` sets them now. */
export const readStatsViews = async (database: Database) => {
  const [row] = await withWorkerTx(database, (tx) =>
    tx.execute<{ value: unknown }>(
      sql`SELECT value FROM remote_config WHERE key = 'stats.refresh_minutes'`,
    ),
  );
  return statsViewsFromKey(row?.value);
};

export const dueViews = (at: Date, views = STATS_VIEWS): string[] =>
  views
    .filter(({ everyMinutes }) => at.getUTCMinutes() % everyMinutes < TICK_MINUTES)
    .map(({ view }) => view);

export interface RefreshOutcome {
  refreshed: string[];
  skipped: string[];
  failed: string[];
}

export const refreshStats = async (
  database: Database,
  options: { logger: Logger; views: readonly string[] },
): Promise<RefreshOutcome> => {
  const outcome: RefreshOutcome = { refreshed: [], skipped: [], failed: [] };
  for (const view of options.views) {
    try {
      const done = await withWorkerTx(database, async (tx) => {
        const [row] = await tx.execute<{ done: boolean }>(
          sql`SELECT refresh_stats_view(${view}) AS done`,
        );
        return row?.done === true;
      });
      if (done) {
        outcome.refreshed.push(view);
      } else {
        outcome.skipped.push(view);
        options.logger.info('stats.refresh skipped: a refresh is still running', { view });
      }
    } catch (error) {
      outcome.failed.push(view);
      // The label only (a driver code or the error's name): a refresh error can quote row values.
      options.logger.error('stats.refresh view failed', { view, error: errorLabel(error) });
    }
  }
  return outcome;
};

export const createStatsRefresh = (
  deps: {
    now?: () => Date;
    /** Tests only: the views to run instead of the ones due now. */
    views?: () => readonly string[];
  } = {},
) =>
  defineJob({
    name: STATS_REFRESH_JOB,
    async handle(_payload, { database, logger }) {
      const views =
        deps.views?.() ??
        dueViews((deps.now ?? (() => new Date()))(), await readStatsViews(database));
      const outcome = await refreshStats(database, { logger, views });
      logger.info('stats.refresh run', {
        refreshed: outcome.refreshed.length,
        skipped: outcome.skipped.length,
        failed: outcome.failed.length,
      });
      if (outcome.failed.length > 0) {
        throw new Error(`stats.refresh: ${outcome.failed.join(', ')} failed`);
      }
    },
  });

export const statsRefresh = createStatsRefresh();

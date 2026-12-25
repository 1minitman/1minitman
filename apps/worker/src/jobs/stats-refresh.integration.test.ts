import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  STATS_VIEWS,
  createStatsRefresh,
  dueViews,
  readStatsViews,
  refreshStats,
  statsViewsFromKey,
} from './stats-refresh';

// MOD-18-WRK-01 `stats.refresh` (P-0654, TRX-435): which views a run refreshes, and on PostgreSQL,
// as the worker: a refresh picks up new rows; a view that fails is logged by name and the others
// still refresh, then the run fails; a view still being refreshed elsewhere is skipped. Fixture
// cases are written as the owner and removed again.

describe('stats.refresh: the views due on a run (MOD-18 plan §4.2)', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 17, 10, minute, 30));

  test('on the hour every view; at :05 the 5-minute view only; at :15 and :30 the 5- and 15-minute views', () => {
    expect(dueViews(at(0)).sort()).toEqual(STATS_VIEWS.map((v) => v.view).sort());
    expect(dueViews(at(5))).toEqual(['mv_moderation_sla']);
    const fifteen = [
      'mv_moderation_sla',
      'mv_admin_daily_kpis',
      'mv_admin_daily_kpis_by_country',
      'mv_revenue_daily',
    ];
    expect(dueViews(at(15))).toEqual(fifteen);
    expect(dueViews(at(30))).toEqual(fifteen);
    // A late tick inside the five-minute step still counts.
    expect(dueViews(at(4))).toEqual(dueViews(at(0)));
  });

  test('every view of the plan, each with its cadence; revenue at the recommended 15 minutes', () => {
    expect(Object.fromEntries(STATS_VIEWS.map((v) => [v.view, v.everyMinutes]))).toEqual({
      mv_moderation_sla: 5,
      mv_admin_daily_kpis: 15,
      mv_admin_daily_kpis_by_country: 15,
      mv_revenue_daily: 15,
      mv_city_weekly_joins: 60,
      mv_active_users_daily: 60,
    });
  });
});

describe("stats.refresh_minutes: each view's cadence from the key (P-1001)", () => {
  const coded = Object.fromEntries(STATS_VIEWS.map((v) => [v.view, v.everyMinutes]));
  const cadences = (value: unknown) =>
    Object.fromEntries(statsViewsFromKey(value).map((v) => [v.view, v.everyMinutes]));

  test('a view the key names takes its cadence; the others keep theirs', () => {
    expect(cadences({ mv_moderation_sla: 10, mv_revenue_daily: 60 })).toEqual({
      ...coded,
      mv_moderation_sla: 10,
      mv_revenue_daily: 60,
    });
  });

  test('a cadence off the 5-minute tick or not dividing the hour, an unknown view, or no object: coded', () => {
    expect(cadences({ mv_moderation_sla: 7, mv_revenue_daily: 45, mv_unknown: 5 })).toEqual(coded);
    for (const value of [null, [], 'x', 15]) expect(cadences(value)).toEqual(coded);
  });
});

const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('stats.refresh on PostgreSQL (P-0654)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const cases: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (cases.length) {
      await owner`DELETE FROM moderation_cases WHERE id = ANY(${`{${cases.join(',')}}`}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  test('stats.refresh_minutes takes effect: a 10-minute cadence leaves mv_moderation_sla out at :05', async () => {
    const at5 = new Date(Date.UTC(2026, 11, 17, 10, 5, 30));
    const [seed] = await owner<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = 'stats.refresh_minutes'`;
    try {
      await owner`
        UPDATE remote_config SET value = ${JSON.stringify({ mv_moderation_sla: 10 })}::text::jsonb
         WHERE key = 'stats.refresh_minutes'`;
      const views = await readStatsViews(worker);
      expect(views.find((v) => v.view === 'mv_moderation_sla')?.everyMinutes).toBe(10);
      expect(dueViews(at5, views)).not.toContain('mv_moderation_sla');
      expect(dueViews(at5)).toContain('mv_moderation_sla');
      // The job itself: at :05 under the key it refreshes nothing; under the seed it refreshes the
      // 5-minute view (review of #987: only the job makes the key do anything).
      const runAt5 = async () => {
        const logger = recordingLogger();
        await createStatsRefresh({ now: () => at5 }).handle({}, { database: worker, logger });
        return logger.lines.find((l) => l.message === 'stats.refresh run')?.fields;
      };
      expect(await runAt5()).toMatchObject({ refreshed: 0, failed: 0 });
      await owner`
        UPDATE remote_config SET value = ${JSON.stringify(seed!.value)}::text::jsonb
         WHERE key = 'stats.refresh_minutes'`;
      expect(await runAt5()).toMatchObject({ refreshed: 1, failed: 0 });
    } finally {
      await owner`
        UPDATE remote_config SET value = ${JSON.stringify(seed!.value)}::text::jsonb
         WHERE key = 'stats.refresh_minutes'`;
    }
  });

  const openOf = async (kind: string) => {
    const [row] = await owner<{ n: number }[]>`
      SELECT coalesce((SELECT open_cases::int FROM mv_moderation_sla WHERE kind = ${kind}::case_kind_t), 0) AS n`;
    return row!.n;
  };

  test('a refresh picks up new rows', async () => {
    const kind = 'restriction_review';
    await refreshStats(worker, { logger: recordingLogger(), views: ['mv_moderation_sla'] });
    const before = await openOf(kind);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, source_table, source_id, sla_due_at)
      VALUES (${kind}::case_kind_t, 'account_restrictions', ${crypto.randomUUID()}, now() + interval '1 day')
      RETURNING id::text AS id`;
    cases.push(row!.id);
    expect(await openOf(kind)).toBe(before);
    const outcome = await refreshStats(worker, {
      logger: recordingLogger(),
      views: ['mv_moderation_sla'],
    });
    expect(outcome).toEqual({ refreshed: ['mv_moderation_sla'], skipped: [], failed: [] });
    expect(await openOf(kind)).toBeGreaterThanOrEqual(before + 1);
  });

  test('every view of the plan refreshes through the worker’s definer', async () => {
    const outcome = await refreshStats(worker, {
      logger: recordingLogger(),
      views: STATS_VIEWS.map((v) => v.view),
    });
    expect(outcome.failed).toEqual([]);
    expect([...outcome.refreshed, ...outcome.skipped].sort()).toEqual(
      STATS_VIEWS.map((v) => v.view).sort(),
    );
  });

  test('one view failing is logged by name; the others still refresh; the run then fails', async () => {
    const logger = recordingLogger();
    const outcome = await refreshStats(worker, {
      logger,
      views: ['mv_not_a_view', 'mv_moderation_sla'],
    });
    expect(outcome).toEqual({
      refreshed: ['mv_moderation_sla'],
      skipped: [],
      failed: ['mv_not_a_view'],
    });
    const failure = logger.lines.find((l) => l.message === 'stats.refresh view failed');
    expect(failure?.fields?.view).toBe('mv_not_a_view');
    // The driver's code, never its message (which can quote values).
    expect(failure?.fields?.error).toBe('22023');
    const job = createStatsRefresh({ views: () => ['mv_not_a_view', 'mv_moderation_sla'] });
    await expect(job.handle({}, { database: worker, logger: recordingLogger() })).rejects.toThrow(
      'mv_not_a_view',
    );
  });

  test('a view still being refreshed elsewhere is skipped, not stacked', async () => {
    const holder = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    try {
      await holder.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('stats.refresh:mv_moderation_sla'))`;
        const logger = recordingLogger();
        const outcome = await refreshStats(worker, { logger, views: ['mv_moderation_sla'] });
        expect(outcome).toEqual({ refreshed: [], skipped: ['mv_moderation_sla'], failed: [] });
        expect(
          logger.lines.some((l) => l.level === 'info' && l.fields?.view === 'mv_moderation_sla'),
        ).toBe(true);
      });
    } finally {
      await holder.end();
    }
  });

  test('migration 0203: stats.refresh runs every five minutes', async () => {
    const [row] = await owner<{ cron: string | null }[]>`
      SELECT cron FROM worker_jobs WHERE name = 'stats.refresh'`;
    expect(row?.cron).toBe('*/5 * * * *');
  });
});

import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { readWholeSetting } from '../config/settings';
import { postgresFailureNotifier, type FailureNotifier } from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import {
  siteDeployerNotConfigured,
  type SiteDeployer,
  type SiteDeployerSource,
} from '../site/deployer';

// `site.publish` (MOD-15-WRK-01a, P-0853, TRX-627; [WEB §6.7]; coordinator rulings of 22 Dec
// 2026). Every minute it takes every queued `cms_publish_runs` row (the outbox a publish, an
// unpublish, a schedule, a rebuild or an applied settings change writes, migration 0250) and builds
// the site once for all of them: trigger the deploy hook, wait for the build, purge the HTML and
// Open Graph caches of the changed paths, record the sitemap (the build writes it), smoke-test the
// home page and the changed items still live (an unpublished page is purged, not
// smoke-tested). Every step is recorded in `steps` with its timing. On a failure the Pages
// deployment is rolled back to the one live before (never the database content: Q3), the runs are
// `rolled_back` (or `failed` when the rollback fails too or there was nothing to roll back to)
// with a short error, and `job.failed` goes to the Jobs page's holders.
//
// With no deployer configured (until MOD-15-OPS-01), runs stay queued: logged once per process
// start or change of state, no failure and no `job.failed` (Q2). One build at a time: while a run
// is `running` and younger than STALE_RUN_MINUTES, nothing new starts; an older one was cut off
// (a worker stopped mid-build) and is closed as failed, with nothing rolled back.

export const SITE_PUBLISH_JOB = 'site.publish';
/** How long a build may take before it counts as failed ([WEB §6.7]: live within 5 minutes). */
export const BUILD_TIMEOUT_MS = 10 * 60_000;
/** A run still `running` after this long was cut off. Above BUILD_TIMEOUT_MS and the attempt. */
export const STALE_RUN_MINUTES = 30;
/** At most this many paths are purged and smoke-tested; more changed: the home page stands in. */
export const MAX_PATHS = 50;
/** P-1008 (TRX-784): the cap as a key, read when each run claims (migration 0290). */
export const MAX_PATHS_SETTING = {
  key: 'cms.publish_max_paths',
  fallback: MAX_PATHS,
  min: 1,
  max: 500,
} as const;

export type StepName = 'deploy' | 'build' | 'purge' | 'sitemap' | 'smoke_test' | 'rollback';

export interface Step {
  name: StepName;
  status: 'succeeded' | 'failed';
  started_at: string;
  finished_at: string;
  detail?: string;
}

export interface SitePublishOptions {
  deployer?: SiteDeployerSource;
  notifier?: (database: Database) => FailureNotifier;
  /** Tests only: these runs and no others; the suites share one database. */
  onlyIds?: readonly string[];
  buildTimeoutMs?: number;
}

interface Claimed {
  ids: string[];
  /** Purged: every changed path, live or taken down, and the listing pages they appear on. */
  paths: string[];
  /** Smoke-tested: the home page, the listings and the changed items still live (an unpublished page is gone). */
  live: string[];
}

/**
 * The public path of a run's item, or null (site-wide runs, settings, items without a page). FAQs
 * have no page of their own: their runs purge '/' only, and the pages that list them wait for a
 * full rebuild (P-0856; noted for MOD-15-OPS-01).
 */
const PATH = sql`CASE r.entity_type
  WHEN 'site_pages' THEN (SELECT site_path(to_jsonb(x) ->> 'locale', '', x.slug)
                            FROM site_pages x WHERE x.id::text = r.entity_id)
  WHEN 'journal_articles' THEN (SELECT site_path(to_jsonb(x) ->> 'locale', '/journal/', x.slug)
                                  FROM journal_articles x WHERE x.id::text = r.entity_id)
  WHEN 'stories' THEN (SELECT site_path(to_jsonb(x) ->> 'locale', '/stories/', x.slug)
                         FROM stories x WHERE x.id::text = r.entity_id)
  WHEN 'careers_jobs' THEN (SELECT site_path(to_jsonb(x) ->> 'locale', '/careers/', x.slug)
                              FROM careers_jobs x WHERE x.id::text = r.entity_id)
  WHEN 'press_items' THEN (SELECT site_path(NULL, '/press/', x.slug)
                             FROM press_items x WHERE x.id::text = r.entity_id AND x.slug IS NOT NULL)
  END`;

/**
 * The listing page of a run's item, or null (pages, settings, site-wide runs, FAQs): a publish or
 * an unpublish changes the list it appears in as well as its own page (coordinator, 23 Dec 2026).
 * Press, careers and investors are English only at launch (GAP-MOD15-06).
 */
const LISTING = sql`CASE r.entity_type
  WHEN 'journal_articles' THEN (SELECT site_path(to_jsonb(x) ->> 'locale', '/journal', '')
                                  FROM journal_articles x WHERE x.id::text = r.entity_id)
  WHEN 'stories' THEN (SELECT site_path(to_jsonb(x) ->> 'locale', '/stories', '')
                         FROM stories x WHERE x.id::text = r.entity_id)
  WHEN 'careers_jobs' THEN (SELECT site_path(to_jsonb(x) ->> 'locale', '/careers', '')
                              FROM careers_jobs x WHERE x.id::text = r.entity_id)
  WHEN 'press_items' THEN '/press'
  END`;

/**
 * Whether a run's item is live now: it has a live revision (B2: an item being edited stays live at
 * its snapshot; unpublish and archive clear it), and a story's consent stands. True for runs
 * without an item page (site-wide, settings).
 */
const LIVE = sql`CASE r.entity_type
  WHEN 'site_pages' THEN (SELECT x.live_revision_id IS NOT NULL FROM site_pages x
                           WHERE x.id::text = r.entity_id)
  WHEN 'journal_articles' THEN (SELECT x.live_revision_id IS NOT NULL FROM journal_articles x
                                 WHERE x.id::text = r.entity_id)
  WHEN 'stories' THEN (SELECT x.live_revision_id IS NOT NULL AND x.withdrawn_at IS NULL
                         FROM stories x WHERE x.id::text = r.entity_id)
  WHEN 'careers_jobs' THEN (SELECT x.live_revision_id IS NOT NULL FROM careers_jobs x
                             WHERE x.id::text = r.entity_id)
  WHEN 'press_items' THEN (SELECT x.live_revision_id IS NOT NULL FROM press_items x
                            WHERE x.id::text = r.entity_id)
  ELSE true
  END`;

/** The paths to purge and smoke-test: the home page and each changed item's, capped. */
export const changedPaths = (
  paths: readonly (string | null)[],
  maxPaths: number = MAX_PATHS,
): string[] => {
  const unique = [...new Set(['/', ...paths.filter((p): p is string => Boolean(p))])];
  return unique.length > maxPaths ? ['/'] : unique;
};

/** A short error for the run: never a token, a URL or a stack. */
const short = (text: string) => text.slice(0, 200);

export const createSitePublish = (options: SitePublishOptions = {}) => {
  const deployerOf = options.deployer ?? siteDeployerNotConfigured;
  const notifierOf = options.notifier ?? postgresFailureNotifier;
  const scope = options.onlyIds ? `{${options.onlyIds.join(',')}}` : null;
  /** Whether the last run found a deployer: the not-configured line is logged on a change only. */
  let configured: boolean | undefined;

  const reportState = (logger: Logger, now: boolean, queued: number) => {
    if (configured === now) return;
    configured = now;
    if (now) logger.info('site deployer configured');
    else logger.warn('site deployer not configured: queued runs wait', { queued });
  };

  /** `interrupted` receives the ids of runs found cut off mid-build, for their alerts. */
  const claim = async (database: Database, interrupted: string[]) => {
    const maxPaths = await readWholeSetting(database, MAX_PATHS_SETTING);
    return withWorkerTx(database, async (tx): Promise<Claimed | 'busy' | null> => {
      // P-1026 (TRX-802): one claim at a time. Without it, two runs that check for a running
      // build at the same moment both find none and both deploy.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('site.publish', 0))`);
      // A run cut off mid-build is closed; nothing of it is rolled back (its outcome is unknown).
      // P-1026: its work is queued again (a cache purge or an unpublish must not be lost) and it
      // raises the job.failed alert after this transaction.
      const stale = (await tx.execute(sql`
        UPDATE cms_publish_runs SET status = 'failed', finished_at = now(),
               error = 'The build was interrupted before it finished.'
         WHERE status = 'running' AND started_at < now() - make_interval(mins => ${STALE_RUN_MINUTES})
           AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
        RETURNING id::text AS id, entity_type, entity_id, version, trigger`)) as unknown as {
        id: string;
        entity_type: string;
        entity_id: string;
        version: number;
        trigger: string;
      }[];
      for (const run of stale) {
        interrupted.push(run.id);
        await tx.execute(sql`
          INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
          VALUES (${run.entity_type}, ${run.entity_id}, ${run.version}, 'queued', ${run.trigger})
          ON CONFLICT (entity_id) WHERE status = 'queued' AND entity_type = 'site' DO NOTHING`);
      }
      const running = (await tx.execute(sql`
        SELECT 1 FROM cms_publish_runs WHERE status = 'running'
           AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[])) LIMIT 1`)) as unknown as unknown[];
      if (running.length > 0) return 'busy';
      const rows = (await tx.execute(sql`
        WITH due AS MATERIALIZED (
          SELECT id FROM cms_publish_runs
           WHERE status = 'queued' AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
           ORDER BY queued_at, id
             FOR UPDATE SKIP LOCKED)
        UPDATE cms_publish_runs r SET status = 'running', started_at = now()
          FROM due WHERE r.id = due.id
        RETURNING r.id::text AS id, ${PATH} AS path, ${LISTING} AS listing,
                  coalesce(${LIVE}, false) AS live`)) as unknown as {
        id: string;
        path: string | null;
        listing: string | null;
        live: boolean;
      }[];
      if (rows.length === 0) return null;
      return {
        ids: rows.map((r) => r.id),
        paths: changedPaths(
          rows.flatMap((r) => [r.path, r.listing]),
          maxPaths,
        ),
        // A listing page stays up when one of its items goes: it is smoke-tested either way.
        live: changedPaths(
          rows.flatMap((r) => [r.live ? r.path : null, r.listing]),
          maxPaths,
        ),
      };
    });
  };

  const queuedCount = async (database: Database) => {
    const [row] = (await withWorkerTx(
      database,
      (tx) =>
        tx.execute(sql`
        SELECT count(*)::int AS n FROM cms_publish_runs
         WHERE status = 'queued' AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))`) as Promise<unknown>,
    )) as { n: number }[];
    return row?.n ?? 0;
  };

  const finish = (
    database: Database,
    ids: readonly string[],
    status: 'succeeded' | 'failed' | 'rolled_back',
    steps: readonly Step[],
    error: string | null,
  ) =>
    withWorkerTx(database, (tx) =>
      tx.execute(sql`
        UPDATE cms_publish_runs SET status = ${status}, steps = ${JSON.stringify(steps)}::jsonb,
               error = ${error}, finished_at = now()
         WHERE id = ANY (${`{${ids.join(',')}}`}::uuid[]) AND status = 'running'`),
    );

  /** Runs one step, recording it; a step that throws is recorded as failed and rethrown. */
  const stepper = (steps: Step[]) => {
    return async <T>(
      name: StepName,
      body: () => Promise<T>,
      detail?: (value: T) => string | undefined,
    ): Promise<T> => {
      const started_at = new Date().toISOString();
      try {
        const value = await body();
        const text = detail?.(value);
        steps.push({
          name,
          status: 'succeeded',
          started_at,
          finished_at: new Date().toISOString(),
          ...(text ? { detail: text } : {}),
        });
        return value;
      } catch (error) {
        steps.push({
          name,
          status: 'failed',
          started_at,
          finished_at: new Date().toISOString(),
          detail: short(error instanceof Error ? error.message : String(error)),
        });
        throw error;
      }
    };
  };

  /**
   * The pipeline; resolves with the error that ended it (null on success), the deployment live
   * before, and whether the deploy hook was called (before it, nothing changed on the host).
   */
  const pipeline = async (
    deployer: SiteDeployer,
    claimed: Claimed,
    steps: Step[],
    signal: AbortSignal | undefined,
  ): Promise<{ error: string | null; previous: string | null; deployed: boolean }> => {
    const step = stepper(steps);
    let previous: string | null = null;
    let deployed = false;
    try {
      previous = await deployer.liveDeployment();
      deployed = true;
      const id = await step(
        'deploy',
        () => deployer.triggerBuild(),
        (value) => `deployment ${value}`,
      );
      const outcome = await step('build', () =>
        deployer.waitForBuild(id, {
          timeoutMs: options.buildTimeoutMs ?? BUILD_TIMEOUT_MS,
          ...(signal ? { signal } : {}),
        }),
      );
      if (outcome !== 'success') {
        steps[steps.length - 1] = {
          ...steps[steps.length - 1]!,
          status: 'failed',
          detail: outcome,
        };
        return {
          error: outcome === 'timeout' ? 'The build timed out.' : 'The build failed.',
          previous,
          deployed,
        };
      }
      await step(
        'purge',
        () => deployer.purge(claimed.paths),
        () => `${claimed.paths.length} paths`,
      );
      await step(
        'sitemap',
        () => Promise.resolve(),
        () => 'written by the build',
      );
      const failing = await step('smoke_test', () => deployer.smokeTest(claimed.live));
      if (failing.length > 0) {
        steps[steps.length - 1] = {
          ...steps[steps.length - 1]!,
          status: 'failed',
          detail: short(`failed: ${failing.join(' ')}`),
        };
        return {
          error: short(`The smoke test failed for ${failing.join(', ')}.`),
          previous,
          deployed,
        };
      }
      return { error: null, previous, deployed };
    } catch (error) {
      return {
        error: short(`The publish stopped: ${error instanceof Error ? error.message : 'error'}.`),
        previous,
        deployed,
      };
    }
  };

  return defineJob({
    name: SITE_PUBLISH_JOB,
    // Below STALE_RUN_MINUTES, so a run is never closed as cut off while its attempt still runs.
    expireInSeconds: 20 * 60,
    async handle(_payload, { database, logger, signal }) {
      const deployer = deployerOf();
      if (!deployer) {
        reportState(logger, false, await queuedCount(database));
        return;
      }
      reportState(logger, true, 0);
      const interrupted: string[] = [];
      const claimed = await claim(database, interrupted);
      for (const id of interrupted) {
        logger.warn('site publish run interrupted: queued again', { run_id: id });
        await notifierOf(database).jobFailed({
          job: SITE_PUBLISH_JOB,
          jobId: id,
          reason: 'run_failed',
        });
      }
      if (claimed === null) return;
      if (claimed === 'busy') {
        logger.info('site publish waits: a build is running');
        return;
      }
      const steps: Step[] = [];
      const { error, previous, deployed } = await pipeline(deployer, claimed, steps, signal);
      if (error === null) {
        await finish(database, claimed.ids, 'succeeded', steps, null);
        logger.info('site published', { runs: claimed.ids.length, paths: claimed.paths.length });
        return;
      }
      // Q3: the Pages deployment goes back to the one live before; the content is never touched.
      // Before the deploy hook was called the live deployment is untouched: nothing to roll back.
      let status: 'failed' | 'rolled_back' = 'failed';
      let message = error;
      if (deployed && previous) {
        try {
          await stepper(steps)(
            'rollback',
            () => deployer.rollback(previous),
            () => `deployment ${previous}`,
          );
          status = 'rolled_back';
        } catch {
          message = short(`${error} The rollback failed too.`);
        }
      } else if (deployed) {
        message = short(`${error} There was no earlier deployment to roll back to.`);
      }
      await finish(database, claimed.ids, status, steps, message);
      logger.warn('site publish failed', { runs: claimed.ids.length, status });
      await notifierOf(database).jobFailed({
        job: SITE_PUBLISH_JOB,
        jobId: claimed.ids[0]!,
        reason: 'run_failed',
      });
    },
  });
};

export const sitePublish = createSitePublish();

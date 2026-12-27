import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { readWholeSetting } from '../config/settings';
import { postgresFailureNotifier, type FailureNotifier } from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import { errorLabel, type Logger } from '../platform/logger';
import {
  deployErrorCode,
  SiteDeployPlaceholderError,
  SiteDeployRefusedError,
  SiteDeployUnavailableError,
  type BuildStatus,
  type SiteDeployer,
  type SiteDeployerSource,
} from '../site/deployer';
import { siteDeployerFromProcess } from '../site/placeholders';

// `site.publish` (MOD-15-WRK-01a, P-0853, TRX-627; [WEB §6.7]; coordinator rulings of 22 Dec
// 2026). Every minute it takes every queued `cms_publish_runs` row (the outbox a publish, an
// unpublish, a schedule, a rebuild or an applied settings change writes, migration 0250) and builds
// the site once for all of them: trigger the build, wait for it, purge the HTML and
// Open Graph caches of the changed paths, record the sitemap (the build writes it), smoke-test the
// home page and the changed items still live (an unpublished page is purged, not
// smoke-tested). Every step is recorded in `steps` with its timing. On a failure the Pages
// deployment is rolled back to the one live before (never the database content: Q3), the runs are
// `rolled_back` (or `failed` when the rollback fails too or there was nothing to roll back to)
// with a short error, and `job.failed` goes to the Jobs page's holders.
//
// One build at a time: while a run is `running` and younger than STALE_RUN_MINUTES, nothing new
// starts; an older one was cut off (a worker stopped mid-build) and is closed as failed, with
// nothing rolled back; its build, when it recorded one, is cancelled before the next build starts.
//
// MOD-15-OPS-01 (P-1128, TRX-902; coordinator rulings of 27 Dec 2026):
// - The deployer is read when each run starts (site/placeholders.ts): the real adapter once every
//   setting is there, else the PLACEHOLDER, which refuses outside local, dev and test.
// - Not configured (the placeholder refuses): the runs stay queued (an outbox: one build covers
//   the backlog later, and an unpublish purge is never lost, P-1026), queued rows get
//   `error = 'not_configured'` (the admin list's line), one `job.failed` a UTC day
//   (`not_configured`, keyed by the date), logged on a change of state; then the job completes.
// - The build is polled every POLL_MS up to the build timeout, each call bounded by CALL_TIMEOUT_MS
//   (a 429 waits its Retry-After, at most RATE_LIMIT_WAIT_MAX_MS); `build_ref` and `deployment_id`
//   are written as soon as they are known (migration 0331), `rolled_back_to` after a rollback. A
//   timed-out build is cancelled before the rollback, and after the rollback the live deployment is
//   read again: anything but the one before counts as a failed rollback.
// - Step details and run errors hold fixed codes (deployErrorCode), never a vendor's text.
// - A site-wide run (`entity_type = 'site'`) or one past the path cap purges the prefix `/`.
// - `handle` throws only when the claim does: a failed pipeline completes the job, so pg-boss never
//   triggers a second build.

export const SITE_PUBLISH_JOB = 'site.publish';
/** How long a build may take before it counts as failed ([WEB §6.7]: live within 5 minutes). */
export const BUILD_TIMEOUT_MS = 10 * 60_000;
/** How often a running build's status is read. */
export const POLL_MS = 10_000;
/** Each call to the host is cut off after this long. */
export const CALL_TIMEOUT_MS = 15_000;
/** A 429 while polling waits its Retry-After, at most this long. */
export const RATE_LIMIT_WAIT_MAX_MS = 30_000;
/** The not-configured notice's id: one a UTC day (`job.failed:site.publish:<id>`). */
export const NOT_CONFIGURED_NOTICE = 'site_deployer_not_configured';
export const notConfiguredNoticeId = (at: Date) =>
  `${NOT_CONFIGURED_NOTICE}:${at.toISOString().slice(0, 10)}`;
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
  /** Tests only: the poll interval, the call bound, the clock and the wait. */
  pollMs?: number;
  callTimeoutMs?: number;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Waits `ms`, or less when the signal aborts. */
const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

interface Claimed {
  ids: string[];
  /** A site-wide run, or more paths than the cap: the whole site is purged (prefix `/`). */
  whole: boolean;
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
  const deployerOf = options.deployer ?? siteDeployerFromProcess;
  const notifierOf = options.notifier ?? postgresFailureNotifier;
  const scope = options.onlyIds ? `{${options.onlyIds.join(',')}}` : null;
  const pollMs = options.pollMs ?? POLL_MS;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? pause;
  /** Whether the last run found a deployer: the not-configured line is logged on a change only. */
  let configured: boolean | undefined;

  const reportState = (logger: Logger, now: boolean, queued: number) => {
    if (configured === now) return;
    configured = now;
    if (now) logger.info('site deployer configured');
    else logger.warn('site deployer not configured: queued runs wait', { queued });
  };

  /** One call to the host, cut off after callTimeoutMs or when the job's signal aborts. */
  const bounded = <T>(signal: AbortSignal | undefined, body: (signal: AbortSignal) => Promise<T>) =>
    body(
      signal
        ? AbortSignal.any([signal, AbortSignal.timeout(callTimeoutMs)])
        : AbortSignal.timeout(callTimeoutMs),
    );

  /**
   * `interrupted` receives the ids of runs found cut off mid-build, for their alerts, and
   * `staleBuilds` the builds they had started, to cancel before a new one.
   */
  const claim = async (database: Database, interrupted: string[], staleBuilds: string[]) => {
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
        RETURNING id::text AS id, entity_type, entity_id, version, trigger, build_ref`)) as unknown as {
        id: string;
        entity_type: string;
        entity_id: string;
        version: number;
        trigger: string;
        build_ref: string | null;
      }[];
      for (const run of stale) {
        interrupted.push(run.id);
        if (run.build_ref) staleBuilds.push(run.build_ref);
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
        RETURNING r.id::text AS id, r.entity_type, ${PATH} AS path, ${LISTING} AS listing,
                  coalesce(${LIVE}, false) AS live`)) as unknown as {
        id: string;
        entity_type: string;
        path: string | null;
        listing: string | null;
        live: boolean;
      }[];
      if (rows.length === 0) return null;
      // Oldest first: the first run's id is the build's reference.
      rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const paths = changedPaths(
        rows.flatMap((r) => [r.path, r.listing]),
        maxPaths,
      );
      const distinct = new Set(['/', ...rows.flatMap((r) => [r.path, r.listing]).filter(Boolean)]);
      return {
        ids: rows.map((r) => r.id),
        whole: rows.some((r) => r.entity_type === 'site') || distinct.size > maxPaths,
        paths,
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

  /**
   * Not configured: the runs stay queued with `error = 'not_configured'` (only where it is not
   * already), and one `job.failed` a UTC day; then the job completes.
   */
  const notConfigured = async (database: Database, logger: Logger) => {
    await withWorkerTx(database, (tx) =>
      tx.execute(sql`
        UPDATE cms_publish_runs SET error = 'not_configured'
         WHERE status = 'queued' AND error IS DISTINCT FROM 'not_configured'
           AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))`),
    );
    reportState(logger, false, await queuedCount(database));
    try {
      await notifierOf(database).jobFailed({
        job: SITE_PUBLISH_JOB,
        jobId: notConfiguredNoticeId(now()),
        reason: 'not_configured',
      });
    } catch (notice) {
      logger.error('not-configured notice not written', { error: errorLabel(notice) });
    }
  };

  /** Writes one of migration 0331's ids on the runs, at once and on its own. */
  const record = (
    database: Database,
    ids: readonly string[],
    column: 'build_ref' | 'deployment_id' | 'rolled_back_to',
    value: string,
  ) =>
    withWorkerTx(database, (tx) =>
      tx.execute(sql`
        UPDATE cms_publish_runs SET ${sql.identifier(column)} = ${value}
         WHERE id = ANY (${`{${ids.join(',')}}`}::uuid[])`),
    );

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

  /** Runs one step, recording it; a step that throws is recorded as failed (its code) and rethrown. */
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
          detail: deployErrorCode(error),
        });
        throw error;
      }
    };
  };

  type BuildOutcome = 'success' | 'failure' | 'canceled' | 'timeout';

  /**
   * Polls the build until it ends or the timeout passes; writes `deployment_id` when it appears.
   * An unavailable host (a 429, a 5xx, no answer) is asked again on the next poll; a refusal ends it.
   */
  const waitForBuild = async (
    database: Database,
    deployer: SiteDeployer,
    ids: readonly string[],
    buildRef: string,
    signal: AbortSignal | undefined,
  ): Promise<{ outcome: BuildOutcome; deploymentId: string | null }> => {
    const deadline = now().getTime() + (options.buildTimeoutMs ?? BUILD_TIMEOUT_MS);
    let recorded: string | null = null;
    for (;;) {
      let wait = pollMs;
      let status: BuildStatus | null = null;
      try {
        status = await bounded(signal, (bound) => deployer.buildStatus(buildRef, bound));
      } catch (error) {
        if (!(error instanceof SiteDeployUnavailableError)) throw error;
        if (error.kind === 'rate_limited') {
          wait = Math.min(
            (error.retryAfterSeconds ?? pollMs / 1000) * 1000,
            RATE_LIMIT_WAIT_MAX_MS,
          );
        }
      }
      if (status?.deploymentId && status.deploymentId !== recorded) {
        recorded = status.deploymentId;
        await record(database, ids, 'deployment_id', recorded);
      }
      if (status && status.state !== 'queued' && status.state !== 'building') {
        return { outcome: status.state, deploymentId: recorded };
      }
      const left = deadline - now().getTime();
      if (left <= 0) return { outcome: 'timeout', deploymentId: recorded };
      await sleep(Math.min(wait, left), signal);
      // A stop (SIGTERM) ends the wait as a timeout: the build is cancelled and rolled back.
      if (signal?.aborted) return { outcome: 'timeout', deploymentId: recorded };
    }
  };

  const BUILD_ERRORS: Record<Exclude<BuildOutcome, 'success'>, string> = {
    failure: 'The build failed.',
    canceled: 'The build was cancelled.',
    timeout: 'The build timed out.',
  };

  /**
   * The pipeline; resolves with the error that ended it (null on success), the deployment live
   * before, and whether a build was asked for (before it, nothing changed on the host).
   */
  const pipeline = async (
    database: Database,
    deployer: SiteDeployer,
    claimed: Claimed,
    steps: Step[],
    signal: AbortSignal | undefined,
    probe: { live: string | null } | { error: unknown },
  ): Promise<{ error: string | null; previous: string | null; deployed: boolean }> => {
    const step = stepper(steps);
    if ('error' in probe) {
      return {
        error: `The publish stopped: ${deployErrorCode(probe.error)}.`,
        previous: null,
        deployed: false,
      };
    }
    const previous = probe.live;
    let deployed = false;
    try {
      // From here the host may change: a trigger that fails may still have started a build.
      deployed = true;
      const { buildRef } = await step(
        'deploy',
        () => bounded(signal, (bound) => deployer.triggerBuild({ runRef: claimed.ids[0]! }, bound)),
        (value) => `build ${value.buildRef}`,
      );
      await record(database, claimed.ids, 'build_ref', buildRef);
      const build = await step(
        'build',
        () => waitForBuild(database, deployer, claimed.ids, buildRef, signal),
        (value) => (value.deploymentId ? `deployment ${value.deploymentId}` : undefined),
      );
      if (build.outcome !== 'success') {
        steps[steps.length - 1] = {
          ...steps[steps.length - 1]!,
          status: 'failed',
          detail: build.outcome,
        };
        if (build.outcome === 'timeout') {
          // P-0853 finding 5: a build left running could still go live after the rollback.
          try {
            await bounded(undefined, (bound) => deployer.cancelBuild(buildRef, bound));
          } catch {
            // Best effort: the rollback below runs either way.
          }
        }
        return { error: BUILD_ERRORS[build.outcome], previous, deployed };
      }
      await step(
        'purge',
        () =>
          bounded(signal, (bound) =>
            deployer.purge(claimed.whole ? { prefixes: ['/'] } : { paths: claimed.paths }, bound),
          ),
        () => (claimed.whole ? 'whole site' : `${claimed.paths.length} paths`),
      );
      await step(
        'sitemap',
        () => Promise.resolve(),
        () => 'written by the build',
      );
      const failing = await step('smoke_test', () => deployer.smokeTest(claimed.live, signal));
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
      return { error: `The publish stopped: ${deployErrorCode(error)}.`, previous, deployed };
    }
  };

  return defineJob({
    name: SITE_PUBLISH_JOB,
    // Below STALE_RUN_MINUTES, so a run is never closed as cut off while its attempt still runs.
    expireInSeconds: 20 * 60,
    async handle(_payload, { database, logger, signal }) {
      const deployer = await deployerOf(database);
      // The probe: the deployment live now, read before anything is claimed. The placeholder
      // refuses here, and the runs stay queued.
      let probe: { live: string | null } | { error: unknown };
      try {
        probe = { live: await bounded(signal, (bound) => deployer.liveDeployment(bound)) };
      } catch (error) {
        if (error instanceof SiteDeployPlaceholderError) {
          await notConfigured(database, logger);
          return;
        }
        probe = { error };
      }
      reportState(logger, true, 0);
      const interrupted: string[] = [];
      const staleBuilds: string[] = [];
      const claimed = await claim(database, interrupted, staleBuilds);
      for (const id of interrupted) {
        logger.warn('site publish run interrupted: queued again', { run_id: id });
        await notifierOf(database).jobFailed({
          job: SITE_PUBLISH_JOB,
          jobId: id,
          reason: 'run_failed',
        });
      }
      // A cut-off run's build is stopped before a new one starts (best effort).
      for (const buildRef of staleBuilds) {
        try {
          await bounded(signal, (bound) => deployer.cancelBuild(buildRef, bound));
        } catch (error) {
          logger.warn('interrupted build not cancelled', { code: deployErrorCode(error) });
        }
      }
      if (claimed === null) return;
      if (claimed === 'busy') {
        logger.info('site publish waits: a build is running');
        return;
      }
      const steps: Step[] = [];
      const { error, previous, deployed } = await pipeline(
        database,
        deployer,
        claimed,
        steps,
        signal,
        probe,
      );
      if (error === null) {
        await finish(database, claimed.ids, 'succeeded', steps, null);
        logger.info('site published', { runs: claimed.ids.length, paths: claimed.paths.length });
        return;
      }
      // Q3: the Pages deployment goes back to the one live before; the content is never touched.
      // Before a build was asked for the live deployment is untouched: nothing to roll back.
      let status: 'failed' | 'rolled_back' = 'failed';
      let message = error;
      if (deployed && previous) {
        try {
          await stepper(steps)(
            'rollback',
            async () => {
              await bounded(undefined, (bound) => deployer.rollback(previous, bound));
              // The rollback is proven by the host: the live deployment is the one before again.
              const live = await bounded(undefined, (bound) => deployer.liveDeployment(bound));
              if (live !== previous) throw new SiteDeployRefusedError('conflict');
            },
            () => `deployment ${previous}`,
          );
          status = 'rolled_back';
          await record(database, claimed.ids, 'rolled_back_to', previous);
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

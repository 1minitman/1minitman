import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import type { FailureNotifier, JobFailure } from '../platform/failure-notifier';
import {
  databaseTestsReady,
  lockingSiteQueue,
  migrationUrl,
  SITE_QUEUE_WAIT_MS,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  SiteDeployRefusedError,
  SiteDeployUnavailableError,
  type SiteDeployer,
} from '../site/deployer';
import { fakeSiteDeployer } from '../site/deployer-fake.test-support';
import { createSiteDeployerSource, readCloudflareZoneId } from '../site/placeholders';
import { contentSchedule } from './content-schedule';
import {
  changedPaths,
  createSitePublish,
  MAX_PATHS,
  notConfiguredNoticeId,
  type SitePublishOptions,
  type Step,
} from './site-publish';
import { createSiteRebuild, REBUILD_EVERY_HOURS, siteRebuild } from './site-rebuild';

// MOD-15-WRK-01a on PostgreSQL (P-0853, TRX-627; exit test "Publish, failure and rollback
// proven"; coordinator rulings of 22 Dec 2026). `site.publish` builds once for every queued run
// through a fake deployer and records each step; a failed build or smoke test rolls the Pages
// deployment back (rolled_back, job.failed); a rollback that fails, or nothing to roll back to,
// leaves the runs failed; not configured (the placeholder refuses), the runs wait as
// `not_configured` with one job.failed a UTC day (P-1128). `content.schedule`
// publishes a due item and queues one site-wide run; `site.rebuild` queues one when a section
// window passes, and never a second while one is queued. Fixtures are written by the owner with
// triggers off (replica mode) and removed after; the suites share one database, so the publish
// runs are scoped to this file's rows and the queued runs of other suites are cleared first.

const ready = databaseTestsReady && Boolean(migrationUrl);
const MINUTE = 60_000;
const at = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();
const letters = randomUUID()
  .slice(0, 8)
  .replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);

const recordingNotifier = () => {
  const failures: JobFailure[] = [];
  const notifier: FailureNotifier = {
    jobFailed: (failure) => (failures.push(failure), Promise.resolve({ notified: 1 })),
  };
  return { notifier, failures };
};

describe.skipIf(!ready)('MOD-15-WRK-01a: site.publish, content.schedule, site.rebuild', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const runs: string[] = [];
  const pages: string[] = [];
  const press: string[] = [];
  const journal: string[] = [];
  let admin = '';

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p0853.${letters}@example.com`}, 'Test Admin', 'publisher', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    admin = a!.id;
  });
  afterAll(async () => {
    // Every queued site run goes, the ones content.schedule and site.rebuild queued here among
    // them: a clear of every suite's, so under the site-queue lock, exclusive (P-1469).
    await lockingSiteQueue(
      'exclusive',
      () =>
        owner`DELETE FROM cms_publish_runs WHERE id = ANY(${runs}::uuid[])
                   OR (entity_type = 'site' AND status = 'queued')`,
    )();
    await owner.begin(async (tx) => {
      // The publish snapshots are immutable (a trigger); with triggers off, the owner removes them.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM content_revisions WHERE entity_id = ANY(${pages}::text[])`;
      // With triggers off the foreign key's cascade does not run either: the sections go first,
      // or orphans are left that a later backup's restore refuses (backups.dump, CI of #852).
      await tx`DELETE FROM site_page_sections WHERE page_id = ANY(${pages}::uuid[])`;
      await tx`DELETE FROM site_pages WHERE id = ANY(${pages}::uuid[])`;
      await tx`DELETE FROM press_items WHERE id = ANY(${press}::uuid[])`;
      await tx`DELETE FROM journal_articles WHERE id = ANY(${journal}::uuid[])`;
    });
    if (admin) await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
    await Promise.all([owner.end(), worker.close()]);
  });

  /** A queued run of `entityType`/`entityId`. */
  const queued = async (entityType = 'site_settings', entityId = `k_${letters}`) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
      VALUES (${entityType}, ${entityId}, 1, 'queued', 'publish') RETURNING id::text AS id`;
    runs.push(row!.id);
    return row!.id;
  };

  /**
   * A page (triggers off), in `status`, with `extra` columns. A published page, or one with
   * `extra.live` (B2: a published page being edited), has a live revision id, as the publish
   * snapshot gives it; with triggers off no snapshot row is written.
   */
  const page = async (slug: string, status: string, extra: Record<string, unknown> = {}) =>
    owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO site_pages (slug, locale, template, title, status, approved_by, publish_at,
                                unpublish_at, published_at, archived_at, live_revision_id)
        VALUES (${slug}, 'en', 'about', 'Synthetic', ${status}::content_status_t, ${admin}::uuid,
                ${(extra.publish_at as string | undefined) ?? null}::timestamptz,
                ${(extra.unpublish_at as string | undefined) ?? null}::timestamptz,
                ${status === 'published' ? new Date().toISOString() : null}::timestamptz,
                ${status === 'archived' ? new Date().toISOString() : null}::timestamptz,
                ${status === 'published' || extra.live ? crypto.randomUUID() : null}::uuid)
        RETURNING id::text AS id`;
      pages.push(row!.id);
      return row!.id;
    });

  const run = async (id: string) => {
    const [row] = await owner<
      { status: string; steps: Step[]; error: string | null; finished_at: Date | null }[]
    >`SELECT status, steps, error, finished_at FROM cms_publish_runs WHERE id = ${id}::uuid`;
    return row!;
  };

  /** Every suite's queued runs: only inside a test that holds the site-queue lock exclusive. */
  const clearQueued = () => owner`DELETE FROM cms_publish_runs WHERE status = 'queued'`;

  test(
    'Publish, failure and rollback proven: three queued runs build once; every step is recorded and all succeed',
    lockingSiteQueue('shared', async () => {
      const slug = `/wrk01a-${letters}`;
      const pageId = await page(slug, 'published');
      const ids = [await queued('site_pages', pageId), await queued(), await queued()];
      const fake = fakeSiteDeployer();
      const { notifier, failures } = recordingNotifier();
      const job = createSitePublish({
        deployer: () => fake.deployer,
        notifier: () => notifier,
        onlyIds: ids,
      });
      await job.handle({}, { database: worker, logger: recordingLogger() });
      expect(fake.builds()).toBe(1);
      expect(fake.calls).toEqual(['trigger', 'status', `purge / ${slug}`, `smoke / ${slug}`]);
      for (const id of ids) {
        const row = await run(id);
        expect(row.status).toBe('succeeded');
        expect(row.error).toBeNull();
        expect(row.finished_at).not.toBeNull();
        expect(row.steps.map((s) => [s.name, s.status])).toEqual([
          ['deploy', 'succeeded'],
          ['build', 'succeeded'],
          ['purge', 'succeeded'],
          ['sitemap', 'succeeded'],
          ['smoke_test', 'succeeded'],
        ]);
        expect(row.steps.every((s) => s.started_at <= s.finished_at)).toBe(true);
      }
      expect(failures).toEqual([]);
      // A rerun finds nothing queued and builds nothing.
      await job.handle({}, { database: worker, logger: recordingLogger() });
      expect(fake.builds()).toBe(1);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'Publish, failure and rollback proven: a failed build rolls the deployment back; the runs are rolled_back with the error and job.failed is raised',
    lockingSiteQueue('shared', async () => {
      const id = await queued();
      const fake = fakeSiteDeployer({ buildOutcome: 'failure' });
      const { notifier, failures } = recordingNotifier();
      await createSitePublish({
        deployer: () => fake.deployer,
        notifier: () => notifier,
        onlyIds: [id],
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(fake.calls).toEqual(['trigger', 'status', 'rollback dep-live']);
      const row = await run(id);
      expect(row.status).toBe('rolled_back');
      expect(row.error).toBe('The build failed.');
      expect(row.steps.map((s) => [s.name, s.status, s.detail ?? null])).toEqual([
        ['deploy', 'succeeded', `build ${id}`],
        ['build', 'failed', 'failure'],
        ['rollback', 'succeeded', 'deployment dep-live'],
      ]);
      expect(failures).toEqual([{ job: 'site.publish', jobId: id, reason: 'run_failed' }]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'Publish, failure and rollback proven: a failed smoke test and a timed-out build roll back too',
    lockingSiteQueue('shared', async () => {
      const smoke = await queued();
      const fake = fakeSiteDeployer({ smokeFails: ['/'] });
      const { notifier, failures } = recordingNotifier();
      await createSitePublish({
        deployer: () => fake.deployer,
        notifier: () => notifier,
        onlyIds: [smoke],
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(await run(smoke)).toMatchObject({
        status: 'rolled_back',
        error: 'The smoke test failed for /.',
      });
      const slow = await queued();
      await createSitePublish({
        deployer: () => fakeSiteDeployer({ buildOutcome: 'building' }).deployer,
        notifier: () => notifier,
        onlyIds: [slow],
        buildTimeoutMs: 0,
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(await run(slow)).toMatchObject({
        status: 'rolled_back',
        error: 'The build timed out.',
      });
      expect(failures).toHaveLength(2);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'Publish, failure and rollback proven: when the rollback fails, or there is nothing to roll back to, the runs are failed',
    lockingSiteQueue('shared', async () => {
      const { notifier, failures } = recordingNotifier();
      const refused = await queued();
      await createSitePublish({
        deployer: () => {
          const fake = fakeSiteDeployer({ buildOutcome: 'failure' });
          fake.failNext('rollback', new SiteDeployRefusedError('conflict'));
          return fake.deployer;
        },
        notifier: () => notifier,
        onlyIds: [refused],
      }).handle({}, { database: worker, logger: recordingLogger() });
      const row = await run(refused);
      expect(row.status).toBe('failed');
      expect(row.error).toBe('The build failed. The rollback failed too.');
      expect(row.steps.at(-1)).toMatchObject({ name: 'rollback', status: 'failed' });
      const first = await queued();
      await createSitePublish({
        deployer: () => {
          const fake = fakeSiteDeployer({ live: null });
          fake.failNext('triggerBuild', new SiteDeployUnavailableError('server'));
          return fake.deployer;
        },
        notifier: () => notifier,
        onlyIds: [first],
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(await run(first)).toMatchObject({
        status: 'failed',
        error:
          'The publish stopped: server_error. There was no earlier deployment to roll back to.',
      });
      expect(failures.map((f) => f.jobId)).toEqual([refused, first]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'P-0856: a published page being edited is still live and smoke-tested (B2); a press item purges and smoke-tests its own page and the /press listing',
    lockingSiteQueue('shared', async () => {
      const editing = `/editing-${letters}`;
      const slug = `p0856-${letters}`;
      const [item] = await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        return tx<{ id: string }[]>`
        INSERT INTO press_items (slug, kind, title, status, published_at, live_revision_id)
        VALUES (${slug}, 'release', 'Synthetic', 'published', now(), ${crypto.randomUUID()}::uuid)
        RETURNING id::text AS id`;
      });
      press.push(item!.id);
      const ids = [
        await queued('site_pages', await page(editing, 'draft', { live: true })),
        await queued('press_items', item!.id),
      ];
      const fake = fakeSiteDeployer();
      await createSitePublish({ deployer: () => fake.deployer, onlyIds: ids }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
      const paths = (prefix: string) =>
        fake.calls
          .find((c) => c.startsWith(prefix))
          ?.split(' ')
          .slice(1)
          .sort();
      expect(paths('purge')).toEqual(['/', editing, '/press', `/press/${slug}`].sort());
      expect(paths('smoke')).toEqual(['/', editing, '/press', `/press/${slug}`].sort());
      for (const id of ids) expect((await run(id)).status).toBe('succeeded');
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    "P-0856: an unpublished journal article purges its page and its locale's /journal listing; the listing is still smoke-tested",
    lockingSiteQueue('shared', async () => {
      const slug = `p0856-gone-${letters}`;
      const [article] = await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        return tx<{ id: string }[]>`
        INSERT INTO journal_articles (slug, locale, title, excerpt, category_id, status, archived_at, body)
        VALUES (${slug}, 'fr', 'Synthetic', 'Excerpt', 1, 'archived', now(), '[]'::jsonb)
        RETURNING id::text AS id`;
      });
      journal.push(article!.id);
      const ids = [await queued('journal_articles', article!.id)];
      const fake = fakeSiteDeployer();
      await createSitePublish({ deployer: () => fake.deployer, onlyIds: ids }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
      const paths = (prefix: string) =>
        fake.calls
          .find((c) => c.startsWith(prefix))
          ?.split(' ')
          .slice(1)
          .sort();
      expect(paths('purge')).toEqual(['/', '/fr/journal', `/fr/journal/${slug}`].sort());
      expect(paths('smoke')).toEqual(['/', '/fr/journal'].sort());
      expect((await run(ids[0]!)).status).toBe('succeeded');
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'an unpublished item is purged but not smoke-tested: its page is gone; live items and the home page are',
    lockingSiteQueue('shared', async () => {
      const gone = `/gone-${letters}`;
      const kept = `/kept-${letters}`;
      const ids = [
        await queued('site_pages', await page(gone, 'archived')),
        await queued('site_pages', await page(kept, 'published')),
      ];
      const fake = fakeSiteDeployer();
      await createSitePublish({ deployer: () => fake.deployer, onlyIds: ids }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
      // RETURNING gives no order: compare each step's paths as a set.
      const paths = (prefix: string) =>
        fake.calls
          .find((c) => c.startsWith(prefix))
          ?.split(' ')
          .slice(1)
          .sort();
      expect(fake.calls.map((c) => c.split(' ')[0])).toEqual([
        'trigger',
        'status',
        'purge',
        'smoke',
      ]);
      expect(paths('purge')).toEqual(['/', gone, kept].sort());
      expect(paths('smoke')).toEqual(['/', kept].sort());
      for (const id of ids) expect((await run(id)).status).toBe('succeeded');
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'past cms.publish_max_paths paths the run purges the whole site, as the run read it (P-1008)',
    lockingSiteQueue('shared', async () => {
      const set = (value: string) =>
        owner`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = 'cms.publish_max_paths'`;
      const ids = [
        await queued('site_pages', await page(`/cap-a-${letters}`, 'published')),
        await queued('site_pages', await page(`/cap-b-${letters}`, 'published')),
      ];
      const fake = fakeSiteDeployer();
      try {
        // Three paths (the home page and two pages) against a cap of two.
        await set('2');
        await createSitePublish({ deployer: () => fake.deployer, onlyIds: ids }).handle(
          {},
          { database: worker, logger: recordingLogger() },
        );
      } finally {
        await set('50');
      }
      // P-1128: the whole site, by the prefix `/`.
      expect(fake.calls.find((c) => c.startsWith('purge'))).toBe('purge-prefix /');
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'a failure before the deploy hook (the live deployment unreadable) fails the runs with job.failed and nothing to roll back',
    lockingSiteQueue('shared', async () => {
      const id = await queued();
      const fake = fakeSiteDeployer();
      fake.failNext('liveDeployment', new SiteDeployUnavailableError('server'));
      const { notifier, failures } = recordingNotifier();
      await createSitePublish({
        deployer: () => fake.deployer,
        notifier: () => notifier,
        onlyIds: [id],
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(fake.calls).toEqual([]);
      expect(await run(id)).toMatchObject({
        status: 'failed',
        error: 'The publish stopped: server_error.',
        steps: [],
      });
      expect((await run(id)).finished_at).not.toBeNull();
      expect(failures).toEqual([{ job: 'site.publish', jobId: id, reason: 'run_failed' }]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'one build at a time: a running run holds the queue; one cut off for 30 minutes is closed as failed, queued again and alerted (P-1026)',
    lockingSiteQueue('shared', async () => {
      const [busy] = await owner<{ id: string }[]>`
      INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, started_at)
      VALUES ('site_settings', ${`busy_${letters}`}, 1, 'running', now()) RETURNING id::text AS id`;
      runs.push(busy!.id);
      const waiting = await queued();
      const fake = fakeSiteDeployer();
      const { notifier, failures } = recordingNotifier();
      const job = createSitePublish({
        deployer: () => fake.deployer,
        onlyIds: [busy!.id, waiting],
        notifier: () => notifier,
      });
      await job.handle({}, { database: worker, logger: recordingLogger() });
      expect(fake.builds()).toBe(0);
      expect((await run(waiting)).status).toBe('queued');
      await owner`UPDATE cms_publish_runs SET started_at = now() - interval '31 minutes'
                 WHERE id = ${busy!.id}::uuid`;
      await job.handle({}, { database: worker, logger: recordingLogger() });
      expect(await run(busy!.id)).toMatchObject({
        status: 'failed',
        error: 'The build was interrupted before it finished.',
      });
      // P-1026: its work is queued again, and the interruption raises job.failed once.
      const again = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM cms_publish_runs
       WHERE entity_id = ${`busy_${letters}`} AND status = 'queued'`;
      runs.push(...again.map((r) => r.id));
      expect(again).toHaveLength(1);
      expect(failures.map((f) => [f.jobId, f.reason])).toEqual([[busy!.id, 'run_failed']]);
      expect((await run(waiting)).status).toBe('succeeded');
      expect(fake.builds()).toBe(1);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'a claim waits for one in flight: a run claimed but not yet committed is found busy, not built beside (P-1026)',
    lockingSiteQueue('shared', async () => {
      const first = await queued('site_settings', `inflight_a_${letters}`);
      const second = await queued('site_settings', `inflight_b_${letters}`);
      const fake = fakeSiteDeployer();
      const job = createSitePublish({ deployer: () => fake.deployer, onlyIds: [first, second] });
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let claimedFirst: () => void = () => {};
      const inFlight = new Promise<void>((resolve) => (claimedFirst = resolve));
      // Another worker's claim of the first run, as site.publish makes it, still open.
      const other = owner.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended('site.publish', 0))`;
        await tx`UPDATE cms_publish_runs SET status = 'running', started_at = now()
                WHERE id = ${first}::uuid`;
        claimedFirst();
        await held;
      });
      await inFlight;
      const handled = job.handle({}, { database: worker, logger: recordingLogger() });
      await Bun.sleep(300);
      release();
      await Promise.all([other, handled]);
      expect(fake.builds()).toBe(0);
      expect((await run(second)).status).toBe('queued');
    }),
    SITE_QUEUE_WAIT_MS,
  );

  /** The three ids of migration 0331 on a run. */
  const ids0331 = async (id: string) => {
    const [row] = await owner<
      { build_ref: string | null; deployment_id: string | null; rolled_back_to: string | null }[]
    >`SELECT build_ref, deployment_id, rolled_back_to FROM cms_publish_runs WHERE id = ${id}::uuid`;
    return { ...row! };
  };

  /** A clock the waits move on: each sleep advances it, and is recorded. */
  const fakeClock = () => {
    let at = Date.parse('2026-12-27T23:59:00Z');
    const waits: number[] = [];
    return {
      now: () => new Date(at),
      sleep: (ms: number) => {
        waits.push(ms);
        at += ms;
        return Promise.resolve();
      },
      waits,
    };
  };

  test(
    'not configured: runs stay queued with error not_configured; one job.failed a UTC day',
    lockingSiteQueue('shared', async () => {
      const id = await queued();
      const { notifier, failures } = recordingNotifier();
      const clock = fakeClock();
      const logger = recordingLogger();
      // Every setting present but no zone id in vendor_settings: still the placeholder, and in
      // staging it refuses (coordinator, 27 Dec 2026).
      expect(await readCloudflareZoneId(worker)).toBeNull();
      const staging = createSiteDeployerSource({
        env: {
          APP_ENV: 'staging',
          SITE_BUILD_GITHUB_TOKEN: 't',
          SITE_BUILD_GITHUB_REPOSITORY: 'o/r',
          SITE_BUILD_WORKFLOW: 'site-publish.yml',
          SITE_BUILD_REF: 'develop',
          CLOUDFLARE_SITE_TOKEN: 't',
          CLOUDFLARE_ACCOUNT_ID: 'a',
          CLOUDFLARE_PAGES_PROJECT_SITE: 'p',
          PUBLIC_SITE_URL: 'https://example.com',
        },
        fetch: () => Promise.reject(new Error('no network in tests')),
      });
      const job = createSitePublish({
        deployer: staging,
        notifier: () => notifier,
        onlyIds: [id],
        now: clock.now,
      });
      await job.handle({}, { database: worker, logger });
      await job.handle({}, { database: worker, logger });
      expect(await run(id)).toMatchObject({ status: 'queued', error: 'not_configured' });
      const today = notConfiguredNoticeId(clock.now());
      expect(today).toBe('site_deployer_not_configured:2026-12-27');
      // The same id all day: the dedupe key keeps it to one notice; the next UTC day is another.
      await clock.sleep(2 * MINUTE);
      await job.handle({}, { database: worker, logger });
      expect(failures).toEqual([
        { job: 'site.publish', jobId: today, reason: 'not_configured' },
        { job: 'site.publish', jobId: today, reason: 'not_configured' },
        {
          job: 'site.publish',
          jobId: 'site_deployer_not_configured:2026-12-28',
          reason: 'not_configured',
        },
      ]);
      expect(logger.lines.filter((l) => l.message.includes('not configured'))).toEqual([
        {
          level: 'warn',
          message: 'site deployer not configured: queued runs wait',
          fields: { queued: 1 },
        },
      ]);
      // A notice that cannot be written is logged; the runs still wait.
      const broken = createSitePublish({
        deployer: () => fakeSiteDeployer({ placeholder: true }).deployer,
        notifier: () => ({ jobFailed: () => Promise.reject(new Error('down')) }),
        onlyIds: [id],
      });
      const quiet = recordingLogger();
      await broken.handle({}, { database: worker, logger: quiet });
      expect(quiet.lines.map((l) => l.message)).toContain('not-configured notice not written');
      // The deployer configured (here the local placeholder): logged, and the backlog builds once,
      // the error cleared.
      const local = createSitePublish({
        deployer: createSiteDeployerSource({ env: { APP_ENV: 'local' } }),
        notifier: () => notifier,
        onlyIds: [id],
      });
      await local.handle({}, { database: worker, logger });
      expect(logger.lines.at(-2)?.message).toBe('site deployer configured');
      expect(await run(id)).toMatchObject({ status: 'succeeded', error: null });
      expect((await ids0331(id)).deployment_id).toStartWith('placeholder-');
      expect(failures).toHaveLength(3);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'the build ref and deployment id are recorded before the build ends',
    lockingSiteQueue('shared', async () => {
      const id = await queued();
      const fake = fakeSiteDeployer({
        statuses: [
          { state: 'queued', deploymentId: null },
          { state: 'building', deploymentId: 'dep-1' },
        ],
      });
      const seen: Awaited<ReturnType<typeof ids0331>>[] = [];
      const deployer: SiteDeployer = {
        ...fake.deployer,
        buildStatus: async (buildRef, signal) => {
          seen.push(await ids0331(id));
          return fake.deployer.buildStatus(buildRef, signal);
        },
      };
      const clock = fakeClock();
      await createSitePublish({
        deployer: () => deployer,
        onlyIds: [id],
        now: clock.now,
        sleep: clock.sleep,
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(seen).toEqual([
        { build_ref: id, deployment_id: null, rolled_back_to: null },
        { build_ref: id, deployment_id: null, rolled_back_to: null },
        { build_ref: id, deployment_id: 'dep-1', rolled_back_to: null },
      ]);
      expect(clock.waits).toEqual([10_000, 10_000]);
      expect(await run(id)).toMatchObject({ status: 'succeeded' });
      expect((await run(id)).steps[1]).toMatchObject({ name: 'build', detail: 'deployment dep-1' });
      expect(await ids0331(id)).toEqual({
        build_ref: id,
        deployment_id: 'dep-1',
        rolled_back_to: null,
      });
      expect(fake.liveId()).toBe('dep-1');
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'a timed-out build is cancelled before the rollback; live is verified after',
    lockingSiteQueue('shared', async () => {
      const { notifier, failures } = recordingNotifier();
      const slow = await queued();
      const fake = fakeSiteDeployer({ buildOutcome: 'building' });
      const clock = fakeClock();
      await createSitePublish({
        deployer: () => fake.deployer,
        notifier: () => notifier,
        onlyIds: [slow],
        buildTimeoutMs: 25_000,
        now: clock.now,
        sleep: clock.sleep,
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(fake.calls).toEqual([
        'trigger',
        'status',
        'status',
        'status',
        'status',
        `cancel ${slow}`,
        'rollback dep-live',
      ]);
      expect(clock.waits).toEqual([10_000, 10_000, 5_000]);
      // The probe, and the read after the rollback.
      expect(fake.liveReads()).toBe(2);
      expect(await run(slow)).toMatchObject({
        status: 'rolled_back',
        error: 'The build timed out.',
      });
      expect((await ids0331(slow)).rolled_back_to).toBe('dep-live');
      // A rollback the host answers but the live deployment does not follow is a failed one.
      const stuck = await queued();
      await createSitePublish({
        deployer: () => fakeSiteDeployer({ smokeFails: ['/'], rollbackSticks: true }).deployer,
        notifier: () => notifier,
        onlyIds: [stuck],
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(await run(stuck)).toMatchObject({
        status: 'failed',
        error: 'The smoke test failed for /. The rollback failed too.',
      });
      expect((await run(stuck)).steps.at(-1)).toMatchObject({
        name: 'rollback',
        status: 'failed',
        detail: 'conflict',
      });
      expect((await ids0331(stuck)).rolled_back_to).toBeNull();
      // A build cancelled at the host rolls back too; a cancel that fails still rolls back.
      const cancelled = await queued();
      await createSitePublish({
        deployer: () => fakeSiteDeployer({ buildOutcome: 'canceled' }).deployer,
        notifier: () => notifier,
        onlyIds: [cancelled],
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(await run(cancelled)).toMatchObject({
        status: 'rolled_back',
        error: 'The build was cancelled.',
      });
      const refused = await queued();
      const noCancel = fakeSiteDeployer({ buildOutcome: 'building' });
      noCancel.failNext('cancelBuild', new SiteDeployUnavailableError('timeout'));
      await createSitePublish({
        deployer: () => noCancel.deployer,
        notifier: () => notifier,
        onlyIds: [refused],
        buildTimeoutMs: 0,
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(noCancel.calls.slice(-2)).toEqual([`cancel ${refused}`, 'rollback dep-live']);
      expect(await run(refused)).toMatchObject({ status: 'rolled_back' });
      expect(failures.map((f) => f.jobId)).toEqual([slow, stuck, cancelled, refused]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'a stop while the build runs ends the wait: the build is cancelled and rolled back',
    lockingSiteQueue('shared', async () => {
      const id = await queued();
      const fake = fakeSiteDeployer({ buildOutcome: 'building' });
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 50);
      const options: SitePublishOptions = {
        deployer: () => fake.deployer,
        onlyIds: [id],
        pollMs: 60_000,
      };
      await createSitePublish(options).handle(
        {},
        { database: worker, logger: recordingLogger(), signal: stop.signal },
      );
      expect(fake.calls).toEqual(['trigger', 'status', `cancel ${id}`, 'rollback dep-live']);
      expect(await run(id)).toMatchObject({ status: 'rolled_back', error: 'The build timed out.' });
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'step details hold fixed codes, never vendor text',
    lockingSiteQueue('shared', async () => {
      const { notifier } = recordingNotifier();
      const id = await queued();
      const fake = fakeSiteDeployer({
        statuses: [
          new SiteDeployUnavailableError('rate_limited', 120),
          new SiteDeployUnavailableError('rate_limited'),
          new SiteDeployUnavailableError('server'),
        ],
      });
      fake.failNext(
        'purge',
        new Error('Cloudflare said: token cf-secret-123 at https://api.example'),
      );
      const clock = fakeClock();
      await createSitePublish({
        deployer: () => fake.deployer,
        notifier: () => notifier,
        onlyIds: [id],
        now: clock.now,
        sleep: clock.sleep,
      }).handle({}, { database: worker, logger: recordingLogger() });
      // A 429 waits its Retry-After, at most 30 s (the poll interval without one); a 5xx polls again.
      expect(clock.waits).toEqual([30_000, 10_000, 10_000]);
      const row = await run(id);
      expect(row).toMatchObject({
        status: 'rolled_back',
        error: 'The publish stopped: server_error.',
      });
      expect(row.steps.find((s) => s.name === 'purge')).toMatchObject({
        status: 'failed',
        detail: 'server_error',
      });
      expect(JSON.stringify(row)).not.toContain('cf-secret');
      // A refusal while polling ends the build at once, with its code.
      const refused = await queued();
      const strict = fakeSiteDeployer({ statuses: [new SiteDeployRefusedError('unauthorized')] });
      await createSitePublish({
        deployer: () => strict.deployer,
        notifier: () => notifier,
        onlyIds: [refused],
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(await run(refused)).toMatchObject({ error: 'The publish stopped: unauthorized.' });
      expect((await run(refused)).steps[1]).toMatchObject({
        name: 'build',
        detail: 'unauthorized',
      });
      // The probe unreachable: nothing is built, the runs fail with the code.
      const down = await queued();
      const unreachable = fakeSiteDeployer({ unreachable: true });
      await createSitePublish({
        deployer: () => unreachable.deployer,
        notifier: () => notifier,
        onlyIds: [down],
      }).handle({}, { database: worker, logger: recordingLogger() });
      expect(unreachable.builds()).toBe(0);
      expect(await run(down)).toMatchObject({
        status: 'failed',
        error: 'The publish stopped: unreachable.',
      });
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'a site-wide run purges the whole site by the prefix /',
    lockingSiteQueue('shared', async () => {
      const id = await queued('site', `site_${letters}`);
      const fake = fakeSiteDeployer();
      await createSitePublish({ deployer: () => fake.deployer, onlyIds: [id] }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
      expect(fake.calls).toEqual(['trigger', 'status', 'purge-prefix /', 'smoke /']);
      expect((await run(id)).steps.find((s) => s.name === 'purge')?.detail).toBe('whole site');
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'a stale run with a build ref is cancelled and queued again',
    lockingSiteQueue('shared', async () => {
      const stale = async (name: string) => {
        const [row] = await owner<{ id: string }[]>`
        INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, started_at, build_ref)
        VALUES ('site_settings', ${`${name}_${letters}`}, 1, 'running',
                now() - interval '31 minutes', ${`ref-${name}`})
        RETURNING id::text AS id`;
        runs.push(row!.id);
        return row!.id;
      };
      const first = await stale('stale_a');
      const waiting = await queued('site_settings', `stale_wait_${letters}`);
      const { notifier, failures } = recordingNotifier();
      const fake = fakeSiteDeployer();
      await createSitePublish({
        deployer: () => fake.deployer,
        notifier: () => notifier,
        onlyIds: [first, waiting],
      }).handle({}, { database: worker, logger: recordingLogger() });
      // Cancelled before the next build starts.
      expect(fake.calls.slice(0, 2)).toEqual(['cancel ref-stale_a', 'trigger']);
      expect(await run(first)).toMatchObject({ status: 'failed' });
      expect((await run(waiting)).status).toBe('succeeded');
      const again = await owner<{ id: string; build_ref: string | null }[]>`
      SELECT id::text AS id, build_ref FROM cms_publish_runs
       WHERE entity_id = ${`stale_a_${letters}`} AND status = 'queued'`;
      runs.push(...again.map((r) => r.id));
      expect([...again].map((r) => r.build_ref)).toEqual([null]);
      expect(failures.map((f) => f.jobId)).toEqual([first]);
      // A cancel that fails is logged by its code; the queue goes on.
      const second = await stale('stale_b');
      const refusing = fakeSiteDeployer();
      refusing.failNext('cancelBuild', new SiteDeployRefusedError('unauthorized'));
      const logger = recordingLogger();
      await createSitePublish({
        deployer: () => refusing.deployer,
        notifier: () => notifier,
        onlyIds: [second],
      }).handle({}, { database: worker, logger });
      expect(
        logger.lines.find((l) => l.message === 'interrupted build not cancelled')?.fields,
      ).toEqual({ code: 'unauthorized' });
      const requeued = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM cms_publish_runs
       WHERE entity_id = ${`stale_b_${letters}`} AND status = 'queued'`;
      runs.push(...requeued.map((r) => r.id));
      expect(requeued).toHaveLength(1);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('changed paths: the home page first, each item once; past the cap the home page stands in', () => {
    expect(changedPaths([null, '/a', '/a', '/pcm/b'])).toEqual(['/', '/a', '/pcm/b']);
    const many = Array.from({ length: MAX_PATHS + 1 }, (_, i) => `/p${i}`);
    expect(changedPaths(many)).toEqual(['/']);
    // P-1008: the cap is cms.publish_max_paths, as the run read it.
    expect(changedPaths(['/a', '/b'], 2)).toEqual(['/']);
    expect(changedPaths(['/a'], 2)).toEqual(['/', '/a']);
  });

  test(
    'content.schedule publishes a due scheduled page and queues one site-wide run; a rerun queues none',
    lockingSiteQueue('exclusive', async () => {
      await clearQueued();
      const pageId = await page(`/due-${letters}`, 'scheduled', { publish_at: at(-1) });
      await contentSchedule.handle({}, { database: worker, logger: recordingLogger() });
      const [row] = await owner<{ status: string }[]>`
      SELECT status FROM site_pages WHERE id = ${pageId}::uuid`;
      expect(row!.status).toBe('published');
      const site = await owner<{ trigger: string }[]>`
      SELECT trigger FROM cms_publish_runs WHERE status = 'queued' AND entity_type = 'site'`;
      expect([...site]).toEqual([{ trigger: 'schedule' }]);
      await contentSchedule.handle({}, { database: worker, logger: recordingLogger() });
      expect((await owner`SELECT 1 FROM cms_publish_runs WHERE status = 'queued'`).length).toBe(1);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'site.rebuild queues one run when a section window passes since the last build, and not twice; nothing when none passed',
    lockingSiteQueue('exclusive', async () => {
      await clearQueued();
      const [done] = await owner<{ id: string }[]>`
      INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, started_at, finished_at)
      VALUES ('site', 'site', 1, 'succeeded', now() - interval '2 hours', now() - interval '1 hour')
      RETURNING id::text AS id`;
      runs.push(done!.id);
      const queuedSite = async () => [
        ...(await owner<{ trigger: string }[]>`
        SELECT trigger FROM cms_publish_runs WHERE status = 'queued'`),
      ];
      // No window has passed and a build succeeded within the day: nothing.
      await siteRebuild.handle({}, { database: worker, logger: recordingLogger() });
      expect(await queuedSite()).toEqual([]);
      const pageId = await page(`/window-${letters}`, 'published');
      // Opened just now: after every build this suite's earlier tests finished.
      await owner`INSERT INTO site_page_sections (page_id, position, inline_content, visible_from)
                VALUES (${pageId}::uuid, 0, '{"kind": "page_header"}'::jsonb, now())`;
      await siteRebuild.handle({}, { database: worker, logger: recordingLogger() });
      await siteRebuild.handle({}, { database: worker, logger: recordingLogger() });
      expect(await queuedSite()).toEqual([{ trigger: 'rebuild' }]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'content.schedule: an archive alone (a scheduled unpublish) queues one site-wide run',
    lockingSiteQueue('exclusive', async () => {
      // Drain whatever else is due in the shared database, so only this page changes below.
      await contentSchedule.handle({}, { database: worker, logger: recordingLogger() });
      await clearQueued();
      const pageId = await page(`/ending-${letters}`, 'published', { unpublish_at: at(-1) });
      const logger = recordingLogger();
      await contentSchedule.handle({}, { database: worker, logger });
      const [row] = await owner<{ status: string }[]>`
      SELECT status FROM site_pages WHERE id = ${pageId}::uuid`;
      expect(row!.status).toBe('archived');
      expect(logger.lines.find((l) => l.message === 'content schedule ran')?.fields).toMatchObject({
        published: 0,
        queued: true,
      });
      const site = await owner<{ trigger: string }[]>`
      SELECT trigger FROM cms_publish_runs WHERE status = 'queued' AND entity_type = 'site'`;
      expect([...site]).toEqual([{ trigger: 'schedule' }]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  /** A site build that succeeded just now: windows before it are already built. */
  const builtNow = async () => {
    const [done] = await owner<{ id: string }[]>`
      INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, started_at, finished_at)
      VALUES ('site', 'site', 1, 'succeeded', now(), now()) RETURNING id::text AS id`;
    runs.push(done!.id);
  };
  const rebuildReason = async (job = siteRebuild) => {
    const logger = recordingLogger();
    await job.handle({}, { database: worker, logger });
    return logger.lines.find((l) => l.message === 'site rebuild checked')?.fields;
  };
  const queuedTriggers = async () => [
    ...(await owner<
      { trigger: string }[]
    >`SELECT trigger FROM cms_publish_runs WHERE status = 'queued'`),
  ];

  test(
    'site.rebuild: a section closing (visible_until passed) since the last build queues one run',
    lockingSiteQueue('exclusive', async () => {
      await clearQueued();
      await builtNow();
      const pageId = await page(`/closing-${letters}`, 'published');
      await owner`INSERT INTO site_page_sections (page_id, position, inline_content, visible_from,
                                                visible_until)
                VALUES (${pageId}::uuid, 0, '{"kind": "page_header"}'::jsonb,
                        now() - interval '1 hour', now())`;
      expect(await rebuildReason()).toEqual({ reason: 'window', queued: true });
      expect(await queuedTriggers()).toEqual([{ trigger: 'rebuild' }]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'site.rebuild: a window on a page that is not published queues nothing',
    lockingSiteQueue('exclusive', async () => {
      await clearQueued();
      await builtNow();
      const pageId = await page(`/draft-${letters}`, 'draft');
      await owner`INSERT INTO site_page_sections (page_id, position, inline_content, visible_from)
                VALUES (${pageId}::uuid, 0, '{"kind": "page_header"}'::jsonb, now())`;
      expect(await rebuildReason()).toEqual({ reason: null, queued: false });
      expect(await queuedTriggers()).toEqual([]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'site.rebuild: with no build succeeded within its day, one run is queued ("daily")',
    lockingSiteQueue('exclusive', async () => {
      await clearQueued();
      await builtNow();
      // The last build is older than a zero-hour "day"; no window passed after it.
      expect(REBUILD_EVERY_HOURS).toBe(24);
      expect(await rebuildReason(createSiteRebuild({ everyHours: 0 }))).toEqual({
        reason: 'daily',
        queued: true,
      });
      expect(await queuedTriggers()).toEqual([{ trigger: 'rebuild' }]);
    }),
    SITE_QUEUE_WAIT_MS,
  );
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import type { FailureNotifier, JobFailure } from '../platform/failure-notifier';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type { BuildOutcome, SiteDeployer } from '../site/deployer';
import { contentSchedule } from './content-schedule';
import { changedPaths, createSitePublish, MAX_PATHS, type Step } from './site-publish';
import { createSiteRebuild, REBUILD_EVERY_HOURS, siteRebuild } from './site-rebuild';

// MOD-15-WRK-01a on PostgreSQL (P-0853, TRX-627; exit test "Publish, failure and rollback
// proven"; coordinator rulings of 22 Dec 2026). `site.publish` builds once for every queued run
// through a fake deployer and records each step; a failed build or smoke test rolls the Pages
// deployment back (rolled_back, job.failed); a rollback that fails, or nothing to roll back to,
// leaves the runs failed; with no deployer the runs wait, logged once (Q2). `content.schedule`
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

/** A deployer that records its calls; each behaviour can be switched to a failure. */
const fakeDeployer = (
  options: {
    live?: string | null;
    build?: BuildOutcome;
    smokeFails?: string[];
    rollbackFails?: boolean;
    triggerThrows?: boolean;
    liveThrows?: boolean;
  } = {},
) => {
  const calls: string[] = [];
  let builds = 0;
  const deployer: SiteDeployer = {
    liveDeployment: () =>
      options.liveThrows
        ? Promise.reject(new Error('host API answered 503'))
        : Promise.resolve(options.live === undefined ? 'dep-live' : options.live),
    triggerBuild: () => {
      calls.push('trigger');
      builds += 1;
      if (options.triggerThrows) return Promise.reject(new Error('deploy hook answered 500'));
      return Promise.resolve(`dep-${builds}`);
    },
    waitForBuild: (id) => (calls.push(`wait ${id}`), Promise.resolve(options.build ?? 'success')),
    purge: (paths) => (calls.push(`purge ${paths.join(' ')}`), Promise.resolve()),
    smokeTest: (paths) => (
      calls.push(`smoke ${paths.join(' ')}`),
      Promise.resolve(options.smokeFails ?? [])
    ),
    rollback: (id) => {
      calls.push(`rollback ${id}`);
      return options.rollbackFails
        ? Promise.reject(new Error('rollback refused'))
        : Promise.resolve();
    },
  };
  return { deployer, calls, builds: () => builds };
};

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
    await owner`DELETE FROM cms_publish_runs WHERE id = ANY(${runs}::uuid[])
                   OR (entity_type = 'site' AND status = 'queued')`;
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

  const clearQueued = () => owner`DELETE FROM cms_publish_runs WHERE status = 'queued'`;

  test('Publish, failure and rollback proven: three queued runs build once; every step is recorded and all succeed', async () => {
    const slug = `/wrk01a-${letters}`;
    const pageId = await page(slug, 'published');
    const ids = [await queued('site_pages', pageId), await queued(), await queued()];
    const fake = fakeDeployer();
    const { notifier, failures } = recordingNotifier();
    const job = createSitePublish({
      deployer: () => fake.deployer,
      notifier: () => notifier,
      onlyIds: ids,
    });
    await job.handle({}, { database: worker, logger: recordingLogger() });
    expect(fake.builds()).toBe(1);
    expect(fake.calls).toEqual(['trigger', 'wait dep-1', `purge / ${slug}`, `smoke / ${slug}`]);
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
  });

  test('Publish, failure and rollback proven: a failed build rolls the deployment back; the runs are rolled_back with the error and job.failed is raised', async () => {
    const id = await queued();
    const fake = fakeDeployer({ build: 'failure' });
    const { notifier, failures } = recordingNotifier();
    await createSitePublish({
      deployer: () => fake.deployer,
      notifier: () => notifier,
      onlyIds: [id],
    }).handle({}, { database: worker, logger: recordingLogger() });
    expect(fake.calls).toEqual(['trigger', 'wait dep-1', 'rollback dep-live']);
    const row = await run(id);
    expect(row.status).toBe('rolled_back');
    expect(row.error).toBe('The build failed.');
    expect(row.steps.map((s) => [s.name, s.status, s.detail ?? null])).toEqual([
      ['deploy', 'succeeded', 'deployment dep-1'],
      ['build', 'failed', 'failure'],
      ['rollback', 'succeeded', 'deployment dep-live'],
    ]);
    expect(failures).toEqual([{ job: 'site.publish', jobId: id, reason: 'run_failed' }]);
  });

  test('Publish, failure and rollback proven: a failed smoke test and a timed-out build roll back too', async () => {
    const smoke = await queued();
    const fake = fakeDeployer({ smokeFails: ['/'] });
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
      deployer: () => fakeDeployer({ build: 'timeout' }).deployer,
      notifier: () => notifier,
      onlyIds: [slow],
    }).handle({}, { database: worker, logger: recordingLogger() });
    expect(await run(slow)).toMatchObject({ status: 'rolled_back', error: 'The build timed out.' });
    expect(failures).toHaveLength(2);
  });

  test('Publish, failure and rollback proven: when the rollback fails, or there is nothing to roll back to, the runs are failed', async () => {
    const { notifier, failures } = recordingNotifier();
    const refused = await queued();
    await createSitePublish({
      deployer: () => fakeDeployer({ build: 'failure', rollbackFails: true }).deployer,
      notifier: () => notifier,
      onlyIds: [refused],
    }).handle({}, { database: worker, logger: recordingLogger() });
    const row = await run(refused);
    expect(row.status).toBe('failed');
    expect(row.error).toBe('The build failed. The rollback failed too.');
    expect(row.steps.at(-1)).toMatchObject({ name: 'rollback', status: 'failed' });
    const first = await queued();
    await createSitePublish({
      deployer: () => fakeDeployer({ live: null, triggerThrows: true }).deployer,
      notifier: () => notifier,
      onlyIds: [first],
    }).handle({}, { database: worker, logger: recordingLogger() });
    expect(await run(first)).toMatchObject({
      status: 'failed',
      error:
        'The publish stopped: deploy hook answered 500. There was no earlier deployment to roll back to.',
    });
    expect(failures.map((f) => f.jobId)).toEqual([refused, first]);
  });

  test('P-0856: a published page being edited is still live and smoke-tested (B2); a press item purges and smoke-tests its own page and the /press listing', async () => {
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
    const fake = fakeDeployer();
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
  });

  test("P-0856: an unpublished journal article purges its page and its locale's /journal listing; the listing is still smoke-tested", async () => {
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
    const fake = fakeDeployer();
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
  });

  test('an unpublished item is purged but not smoke-tested: its page is gone; live items and the home page are', async () => {
    const gone = `/gone-${letters}`;
    const kept = `/kept-${letters}`;
    const ids = [
      await queued('site_pages', await page(gone, 'archived')),
      await queued('site_pages', await page(kept, 'published')),
    ];
    const fake = fakeDeployer();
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
    expect(fake.calls.map((c) => c.split(' ')[0])).toEqual(['trigger', 'wait', 'purge', 'smoke']);
    expect(paths('purge')).toEqual(['/', gone, kept].sort());
    expect(paths('smoke')).toEqual(['/', kept].sort());
    for (const id of ids) expect((await run(id)).status).toBe('succeeded');
  });

  test('past cms.publish_max_paths paths the run purges the whole site, as the run read it (P-1008)', async () => {
    const set = (value: string) =>
      owner`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = 'cms.publish_max_paths'`;
    const ids = [
      await queued('site_pages', await page(`/cap-a-${letters}`, 'published')),
      await queued('site_pages', await page(`/cap-b-${letters}`, 'published')),
    ];
    const fake = fakeDeployer();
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
    expect(fake.calls.find((c) => c.startsWith('purge'))).toBe('purge /');
  });

  test('a failure before the deploy hook (the live deployment unreadable) fails the runs with job.failed and nothing to roll back', async () => {
    const id = await queued();
    const fake = fakeDeployer({ liveThrows: true });
    const { notifier, failures } = recordingNotifier();
    await createSitePublish({
      deployer: () => fake.deployer,
      notifier: () => notifier,
      onlyIds: [id],
    }).handle({}, { database: worker, logger: recordingLogger() });
    expect(fake.calls).toEqual([]);
    expect(await run(id)).toMatchObject({
      status: 'failed',
      error: 'The publish stopped: host API answered 503.',
      steps: [],
    });
    expect((await run(id)).finished_at).not.toBeNull();
    expect(failures).toEqual([{ job: 'site.publish', jobId: id, reason: 'run_failed' }]);
  });

  test('Q2: with no deployer configured the runs stay queued, logged once, with no job.failed', async () => {
    const id = await queued();
    const { notifier, failures } = recordingNotifier();
    const job = createSitePublish({ notifier: () => notifier, onlyIds: [id] });
    const logger = recordingLogger();
    await job.handle({}, { database: worker, logger });
    await job.handle({}, { database: worker, logger });
    expect((await run(id)).status).toBe('queued');
    expect(logger.lines.filter((l) => l.message.includes('not configured'))).toEqual([
      {
        level: 'warn',
        message: 'site deployer not configured: queued runs wait',
        fields: { queued: 1 },
      },
    ]);
    expect(failures).toEqual([]);
    // A deployer arriving is a change of state: logged once, and the queued run builds.
    let deployer: SiteDeployer | null = null;
    const later = createSitePublish({
      deployer: () => deployer,
      notifier: () => notifier,
      onlyIds: [id],
    });
    await later.handle({}, { database: worker, logger });
    deployer = fakeDeployer().deployer;
    await later.handle({}, { database: worker, logger });
    expect(logger.lines.filter((l) => l.message.startsWith('site deployer')).length).toBe(3);
    expect((await run(id)).status).toBe('succeeded');
  });

  test('one build at a time: a running run holds the queue; one cut off for 30 minutes is closed as failed, queued again and alerted (P-1026)', async () => {
    const [busy] = await owner<{ id: string }[]>`
      INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, started_at)
      VALUES ('site_settings', ${`busy_${letters}`}, 1, 'running', now()) RETURNING id::text AS id`;
    runs.push(busy!.id);
    const waiting = await queued();
    const fake = fakeDeployer();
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
  });

  test('a claim waits for one in flight: a run claimed but not yet committed is found busy, not built beside (P-1026)', async () => {
    const first = await queued('site_settings', `inflight_a_${letters}`);
    const second = await queued('site_settings', `inflight_b_${letters}`);
    const fake = fakeDeployer();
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
  });

  test('changed paths: the home page first, each item once; past the cap the home page stands in', () => {
    expect(changedPaths([null, '/a', '/a', '/pcm/b'])).toEqual(['/', '/a', '/pcm/b']);
    const many = Array.from({ length: MAX_PATHS + 1 }, (_, i) => `/p${i}`);
    expect(changedPaths(many)).toEqual(['/']);
    // P-1008: the cap is cms.publish_max_paths, as the run read it.
    expect(changedPaths(['/a', '/b'], 2)).toEqual(['/']);
    expect(changedPaths(['/a'], 2)).toEqual(['/', '/a']);
  });

  test('content.schedule publishes a due scheduled page and queues one site-wide run; a rerun queues none', async () => {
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
  });

  test('site.rebuild queues one run when a section window passes since the last build, and not twice; nothing when none passed', async () => {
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
  });

  test('content.schedule: an archive alone (a scheduled unpublish) queues one site-wide run', async () => {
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
  });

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

  test('site.rebuild: a section closing (visible_until passed) since the last build queues one run', async () => {
    await clearQueued();
    await builtNow();
    const pageId = await page(`/closing-${letters}`, 'published');
    await owner`INSERT INTO site_page_sections (page_id, position, inline_content, visible_from,
                                                visible_until)
                VALUES (${pageId}::uuid, 0, '{"kind": "page_header"}'::jsonb,
                        now() - interval '1 hour', now())`;
    expect(await rebuildReason()).toEqual({ reason: 'window', queued: true });
    expect(await queuedTriggers()).toEqual([{ trigger: 'rebuild' }]);
  });

  test('site.rebuild: a window on a page that is not published queues nothing', async () => {
    await clearQueued();
    await builtNow();
    const pageId = await page(`/draft-${letters}`, 'draft');
    await owner`INSERT INTO site_page_sections (page_id, position, inline_content, visible_from)
                VALUES (${pageId}::uuid, 0, '{"kind": "page_header"}'::jsonb, now())`;
    expect(await rebuildReason()).toEqual({ reason: null, queued: false });
    expect(await queuedTriggers()).toEqual([]);
  });

  test('site.rebuild: with no build succeeded within its day, one run is queued ("daily")', async () => {
    await clearQueued();
    await builtNow();
    // The last build is older than a zero-hour "day"; no window passed after it.
    expect(REBUILD_EVERY_HOURS).toBe(24);
    expect(await rebuildReason(createSiteRebuild({ everyHours: 0 }))).toEqual({
      reason: 'daily',
      queued: true,
    });
    expect(await queuedTriggers()).toEqual([{ trigger: 'rebuild' }]);
  });
});

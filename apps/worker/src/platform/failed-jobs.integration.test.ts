import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { PgBoss } from 'pg-boss';
import { reportFailedQueueJobs } from './failed-jobs';
import { JOB_FAILED_LINK, jobFailedKey, postgresFailureNotifier } from './failure-notifier';
import { testAdminHolding, type TestAdmin } from './test-admins';
import { databaseTestsReady, queueUrl, testJobName, workerUrl } from './test-database';
import { recordingLogger } from './test-support';

// P-1086 (TRX-862; P-1082 #13): the failed-jobs poll on the real queue. pg-boss itself fails the
// jobs (as a timeout or a crash leaves them); the poll reads pgboss.job through the queue login and
// writes job.failed through the worker login. Each pass is limited to this file's queue
// (`onlyNames`), as the database is shared; the checks are on this file's own jobs.read admin.

describe.skipIf(!databaseTestsReady)('the failed-jobs poll on PostgreSQL and pg-boss', () => {
  let database: Database;
  let boss: PgBoss;
  let started = false;
  let watcher: TestAdmin;
  const name = testJobName('failed');
  const healthy = testJobName('healthy');

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    watcher = await testAdminHolding(database.sql, ['jobs.read']);
    boss = new PgBoss({
      connectionString: queueUrl ?? '',
      createSchema: false,
      schedule: false,
      supervise: false,
    });
    await boss.start();
    started = true;
    await boss.createQueue(name);
    await boss.createQueue(healthy);
  }, 120_000);
  afterAll(async () => {
    if (started) {
      await boss.deleteQueue(name);
      await boss.deleteQueue(healthy);
      await boss.stop({ graceful: false, timeout: 2_000 });
    }
    await watcher.remove();
    await database.close();
  });

  const failedJob = async () => {
    const id = (await boss.send(name, {}, { retryLimit: 0 }))!;
    await boss.fail(name, id);
    expect((await boss.getJobById(name, id))?.state).toBe('failed');
    return id;
  };
  const pass = () =>
    reportFailedQueueJobs({
      queue: boss.getDb(),
      database,
      notifier: postgresFailureNotifier(database),
      logger: recordingLogger(),
      onlyNames: [name, healthy],
    });

  test('a job left failed raises job.failed once; a second pass writes nothing; a completed job never alerts', async () => {
    const id = await failedJob();
    const done = (await boss.send(healthy, {}, { retryLimit: 0 }))!;
    await boss.complete(healthy, done);
    const first = await pass();
    expect(first.reported).toBeGreaterThanOrEqual(1);
    expect(await watcher.jobFailed(name, id)).toBe(1);
    // GAP-MOD00-31 (P-1316): the job's name as the title, worded by the console from the type,
    // and a link to A31's Jobs page.
    expect(await watcher.notices(jobFailedKey(name, id))).toEqual([
      expect.objectContaining({ type: 'job.failed', title: name, link: JOB_FAILED_LINK }),
    ]);
    expect(JOB_FAILED_LINK).toBe('/platform/jobs');
    expect(await watcher.jobFailed(healthy, done)).toBe(0);
    const second = await pass();
    expect(second.reported).toBe(0);
    expect(await watcher.jobFailed(name, id)).toBe(1);
  });

  test('a failure runAttempt already reported is a no-op for the poll', async () => {
    const id = await failedJob();
    await postgresFailureNotifier(database).jobFailed({
      job: name,
      jobId: id,
      reason: 'retries_exhausted',
    });
    expect(await watcher.jobFailed(name, id)).toBe(1);
    expect((await pass()).reported).toBe(0);
    expect(await watcher.jobFailed(name, id)).toBe(1);
  });

  const pagedPass = (batchSize: number, maxPerPass?: number) =>
    reportFailedQueueJobs({
      queue: boss.getDb(),
      database,
      notifier: postgresFailureNotifier(database),
      logger: recordingLogger(),
      onlyNames: [name, healthy],
      batchSize,
      ...(maxPerPass === undefined ? {} : { maxPerPass }),
    });

  test('review of #1049: a burst larger than a page is reported whole, past failures already known', async () => {
    await pass(); // every earlier failure of this file is known before the burst
    const ids = [await failedJob(), await failedJob(), await failedJob()];
    const first = await pagedPass(2);
    expect(first.reported).toBe(3);
    for (const id of ids) expect(await watcher.jobFailed(name, id)).toBe(1);
    expect((await pagedPass(2)).reported).toBe(0);
  });

  test('review of #1049: a backlog past the per-pass ceiling is reported over the next passes', async () => {
    await pass();
    const ids = [await failedJob(), await failedJob(), await failedJob()];
    expect((await pagedPass(2, 2)).reported).toBe(2);
    expect((await pagedPass(2, 2)).reported).toBe(1);
    expect((await pagedPass(2, 2)).reported).toBe(0);
    for (const id of ids) expect(await watcher.jobFailed(name, id)).toBe(1);
  });

  test('the poll reads pgboss.job only: the job is left as it was', async () => {
    const id = await failedJob();
    await pass();
    expect((await boss.getJobById(name, id))?.state).toBe('failed');
  });
});

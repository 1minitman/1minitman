import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { PgBoss } from 'pg-boss';
import { processRunRequests, RUN_REQUEST_ACTIONS, RUN_REQUEST_TARGET } from './run-requests';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  locking,
  queueUrl,
  testJobName,
  workerUrl,
} from './test-database';

// MOD-02-WRK-02 (TRX-138) on PostgreSQL and pg-boss: the poller as `app_worker`, the queue as
// `app_queue`. Catalogue rows, queues, the admin and the requests made here are removed afterwards;
// the audit rows stay (append-only).
describe.skipIf(!databaseTestsReady)('job_run_requests poller', () => {
  let database: Database;
  let boss: PgBoss;
  let started = false;
  const admin = crypto.randomUUID();
  const names = {
    runnable: testJobName('runnable'),
    inactive: testJobName('inactive'),
    // In the catalogue and runnable, but without a queue: the send fails.
    queueless: testJobName('queueless'),
  };
  /** This file's requests: each pass takes among them only (P-1460). */
  const made: string[] = [];
  const deps = () => ({
    database,
    queue: boss,
    onlyIds: [...made],
  });

  // processRunRequests takes every pending request in the table. Each pass here takes this file's
  // only (`onlyIds`, P-1460): other suites file pending requests without the lock (the API's
  // waitlist and network-rules tests), and they never enter these counts. Each test still files,
  // passes over and checks its requests inside one lock span (`locking`), and every request it
  // leaves is handled before the lock goes.
  beforeAll(async () => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 4 });
    for (const [name, active] of [
      [names.runnable, true],
      [names.inactive, false],
      [names.queueless, true],
    ] as const) {
      await database.sql`
        INSERT INTO worker_jobs (name, schedule, description, run_now_allowed, is_active)
        VALUES (${name}, 'test', 'MOD-02-WRK-02 poller test', true, ${active})`;
    }
    await database.sql`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${admin}, ${`wrk-${admin}@example.com`}, 'Test Admin', 'Tester', 'active',
              'not-a-real-hash')`;
    boss = new PgBoss({
      connectionString: queueUrl ?? '',
      createSchema: false,
      schedule: false,
      supervise: false,
    });
    await boss.start();
    started = true;
    await boss.createQueue(names.runnable);
    await boss.createQueue(names.inactive);
  }, 120_000);

  // Deleting the admin can meet partition DDL (P-0305), so the clean-up holds the lock.
  afterAll(async () => {
    await locked(cleanUp);
  }, LOCK_WAIT_MS);
  const cleanUp = async () => {
    const all = Object.values(names);
    await database.sql`DELETE FROM job_run_requests WHERE job_name = ANY(${all})`;
    if (started) {
      await boss.deleteQueue(names.runnable);
      await boss.deleteQueue(names.inactive);
      await boss.stop({ graceful: false, timeout: 2_000 });
    }
    await database.sql`DELETE FROM admin_users WHERE id = ${admin}`;
    await database.sql`DELETE FROM worker_jobs WHERE name = ANY(${all})`;
    await database.close();
  };

  const request = async (name: string, sourceJobId: string | null = null) => {
    const [row] = await database.sql<{ id: string }[]>`
      INSERT INTO job_run_requests (job_name, kind, source_job_id, requested_by)
      VALUES (${name}, ${sourceJobId ? 'retry' : 'run'}, ${sourceJobId}::uuid, ${admin})
      RETURNING id`;
    made.push(row!.id);
    return row!.id;
  };
  const stateOf = async (id: string) => {
    const [row] = await database.sql<
      { status: string; sent_job_id: string | null; detail: string | null; handled: boolean }[]
    >`SELECT status, sent_job_id, detail, handled_at IS NOT NULL AS handled
        FROM job_run_requests WHERE id = ${id}`;
    return row;
  };
  const auditOf = async (id: string) => [
    ...(await database.sql<
      { actor_kind: string; action: string; before: unknown; after: unknown }[]
    >`
      SELECT actor_kind, action, before, after FROM admin_audit_log
       WHERE target_type = ${RUN_REQUEST_TARGET} AND target_id = ${id}
         AND action LIKE 'job.run_request.%'`),
  ];

  test(
    'a run is sent once, with the request id as the job id, and audited',
    locking(async () => {
      const id = await request(names.runnable);
      expect(await processRunRequests(deps())).toMatchObject({ sent: 1 });
      expect(await stateOf(id)).toEqual({
        status: 'sent',
        sent_job_id: id,
        detail: null,
        handled: true,
      });
      const job = await boss.getJobById(names.runnable, id);
      expect(job?.state).toBe('created');
      expect(await auditOf(id)).toEqual([
        {
          actor_kind: 'system',
          action: RUN_REQUEST_ACTIONS.sent,
          before: { status: 'pending' },
          after: { status: 'sent', sent_job_id: id, detail: null },
        },
      ]);
      // A repeat after a lost commit inserts nothing: the job id is taken.
      expect(await boss.send(names.runnable, {}, { id })).toBeNull();
      // The pending run is gone, so the next pass has nothing for this job.
      expect(await processRunRequests(deps())).toEqual({ sent: 0, refused: 0, failed: 0 });
      await boss.deleteJob(names.runnable, id);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'the catalogue refuses an inactive job; a missing queue fails by its label',
    locking(async () => {
      const inactive = await request(names.inactive);
      const queueless = await request(names.queueless);
      expect(await processRunRequests(deps())).toEqual({ sent: 0, refused: 1, failed: 1 });
      expect(await stateOf(inactive)).toEqual({
        status: 'refused',
        sent_job_id: null,
        detail: 'this job is not active',
        handled: true,
      });
      const failed = await stateOf(queueless);
      expect(failed?.status).toBe('failed');
      expect(failed?.detail).toStartWith('queue error: ');
      expect((await auditOf(inactive))[0]?.action).toBe(RUN_REQUEST_ACTIONS.refused);
      expect((await auditOf(queueless))[0]?.action).toBe(RUN_REQUEST_ACTIONS.failed);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'onlyIds takes only those requests; without it the oldest pending request goes (P-1460)',
    locking(async () => {
      // Two jobs: one open run per job (`uq_job_run_requests_open_run`).
      const older = await request(names.inactive);
      const newer = await request(names.queueless);
      expect(await processRunRequests({ ...deps(), onlyIds: [newer] })).toEqual({
        sent: 0,
        refused: 0,
        failed: 1,
      });
      expect(await stateOf(newer)).toMatchObject({ status: 'failed' });
      expect(await stateOf(older)).toMatchObject({ status: 'pending' });
      // The default is the job's: the oldest pending request of the whole table. `older` dates
      // from -infinity, before any request another suite can leave.
      await database.sql`UPDATE job_run_requests SET created_at = '-infinity' WHERE id = ${older}`;
      expect(await processRunRequests({ database, queue: boss, batchSize: 1 })).toMatchObject({
        refused: 1,
      });
      expect(await stateOf(older)).toMatchObject({ status: 'refused' });
    }),
    LOCK_WAIT_MS,
  );

  // P-1404 (TRX-1179): the queue calls run on the queue login's own connection, so a pass whose
  // transaction rolls back after its retry leaves the request pending and the job retried. The
  // next pass finds the job retried since the request and records it sent, not refused.
  test(
    'a retry done by a pass that rolled back is recorded sent on the next pass',
    locking(async () => {
      const jobId = (await boss.send(names.runnable, {}, { retryLimit: 0 }))!;
      await boss.fail(names.runnable, jobId);
      const id = await request(names.runnable, jobId);
      // The rolled-back pass: its retry reached the queue, its transaction did not commit.
      expect((await boss.retry(names.runnable, jobId)).affected).toBe(1);
      expect(await processRunRequests(deps())).toMatchObject({ sent: 1, refused: 0 });
      expect(await stateOf(id)).toMatchObject({ status: 'sent', sent_job_id: jobId });
      expect((await auditOf(id))[0]?.action).toBe(RUN_REQUEST_ACTIONS.sent);
      await boss.deleteJob(names.runnable, jobId);
    }),
    LOCK_WAIT_MS,
  );

  // P-1404 (TRX-1179): the catalogue is read on the pass's own transaction, so a pool of one
  // connection is enough. Before, the read waited for the connection its transaction held.
  test(
    'a pass on a pool of one connection completes',
    locking(async () => {
      const one = createDatabase({
        url: workerUrl ?? '',
        surface: 'worker',
        appEnv: 'local',
        max: 1,
      });
      try {
        const id = await request(names.runnable);
        const pass = await Promise.race([
          processRunRequests({ database: one, queue: boss, onlyIds: [id] }),
          new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 10_000)),
        ]);
        expect(pass).toMatchObject({ sent: 1 });
        expect(await stateOf(id)).toMatchObject({ status: 'sent', sent_job_id: id });
        await boss.deleteJob(names.runnable, id);
      } finally {
        await one.close();
      }
    }),
    LOCK_WAIT_MS,
  );

  test(
    'a retry of a failed job is sent; once it is no longer failed it is refused',
    locking(async () => {
      const jobId = (await boss.send(names.runnable, {}, { retryLimit: 0 }))!;
      await boss.fail(names.runnable, jobId);
      const first = await request(names.runnable, jobId);
      expect(await processRunRequests(deps())).toMatchObject({ sent: 1 });
      expect(await stateOf(first)).toMatchObject({ status: 'sent', sent_job_id: jobId });
      expect((await boss.getJobById(names.runnable, jobId))?.state).toBe('retry');
      const second = await request(names.runnable, jobId);
      expect(await processRunRequests(deps())).toMatchObject({ refused: 1 });
      expect(await stateOf(second)).toMatchObject({
        status: 'refused',
        detail: 'the job is no longer failed',
      });
      await boss.deleteJob(names.runnable, jobId);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'two pollers at once take each request exactly once',
    locking(async () => {
      const failedIds: string[] = [];
      for (let n = 0; n < 4; n += 1) {
        const jobId = (await boss.send(names.runnable, {}, { retryLimit: 0 }))!;
        await boss.fail(names.runnable, jobId);
        failedIds.push(jobId);
      }
      const ids = await Promise.all(failedIds.map((jobId) => request(names.runnable, jobId)));
      const [a, b] = await Promise.all([
        processRunRequests({ ...deps(), batchSize: 4 }),
        processRunRequests({ ...deps(), batchSize: 4 }),
      ]);
      expect(a.sent + b.sent).toBe(4);
      for (const id of ids) {
        expect((await stateOf(id))?.status).toBe('sent');
        expect(await auditOf(id)).toHaveLength(1);
      }
      for (const jobId of failedIds) await boss.deleteJob(names.runnable, jobId);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'audit.verify_chain: a request without its range is refused; with it, the range and who asked are sent (TRX-181)',
    locking(async () => {
      const verify = 'audit.verify_chain';
      const hadQueue = (await boss.getQueue(verify)) !== null;
      if (!hadQueue) await boss.createQueue(verify);
      // One open run per job (`uq_job_run_requests_open_run`): a pending one another file left
      // would refuse this file's insert.
      await database.sql`DELETE FROM job_run_requests WHERE job_name = ${verify} AND status = 'pending'`;
      const ids: string[] = [];
      try {
        const bare = await request(verify);
        ids.push(bare);
        expect(await processRunRequests(deps())).toMatchObject({ sent: 0, refused: 1 });
        expect(await stateOf(bare)).toMatchObject({
          status: 'refused',
          detail: 'this job runs only with parameters, from POST /audit/chain-runs',
        });

        const range = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
        const [row] = await database.sql<{ id: string }[]>`
        INSERT INTO job_run_requests (job_name, kind, requested_by, params)
        VALUES (${verify}, 'run', ${admin}, ${JSON.stringify(range)}::jsonb)
        RETURNING id`;
        ids.push(row!.id);
        made.push(row!.id);
        expect(await processRunRequests(deps())).toMatchObject({ sent: 1 });
        const job = await boss.getJobById(verify, row!.id);
        expect(job?.data).toEqual({ ...range, requested_by: admin });
        await boss.deleteJob(verify, row!.id);
      } finally {
        await database.sql`DELETE FROM job_run_requests WHERE id = ANY(${ids}::uuid[])`;
        if (!hadQueue) await boss.deleteQueue(verify);
      }
    }),
    LOCK_WAIT_MS,
  );
});

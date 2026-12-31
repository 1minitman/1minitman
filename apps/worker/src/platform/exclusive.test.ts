import { describe, expect, test } from 'bun:test';
import { jobs } from '../jobs';
import { createRetentionPurge } from '../jobs/retention-purge';
import { runAttempt, type Attempt } from './attempt';
import {
  createExclusiveLock,
  ExclusiveBusyError,
  ExclusiveLockLostError,
  ExclusiveLockUnavailableError,
  isPooledDatabaseUrl,
  POOLED_LOCK_URL_REASON,
  type ExclusiveGroup,
  type ExclusiveLock,
} from './exclusive-lock';
import { defineJob } from './job';
import { startRunner, type Queue } from './runner';
import { catalogueRow, fakeDeps, memoryCatalogue } from './test-support';

// P-1286 (TRX-1060, GAP-MOD16-48): exclusive jobs run under their group's lock; a busy lock is a
// quiet retry until the retries run out; the lock needs a direct (non-pooled) connection, and on a
// pooled one the worker runs but the group's jobs are refused and alerted, never run unprotected.

const POOLED_URL = 'postgres://u:p@ep-cool-name-123456-pooler.eu-central-1.aws.neon.tech/db';

/** Enough of pg-boss for startRunner; keeps each queue's handler. */
const fakeQueue = () => {
  const handlers = new Map<string, (batch: Attempt[]) => Promise<unknown>>();
  const queue = {
    getQueue: () => Promise.resolve(null),
    createQueue: () => Promise.resolve(),
    work: (name: string, _options: unknown, handler: (batch: Attempt[]) => Promise<unknown>) => {
      handlers.set(name, handler);
      return Promise.resolve('worker-id');
    },
    schedule: () => Promise.resolve(),
    unschedule: () => Promise.resolve(),
  } as unknown as Queue;
  return { queue, handlers };
};

const attempt = (overrides: Partial<Attempt> = {}): Attempt => ({
  id: 'job-1',
  data: {},
  retryCount: 0,
  retryLimit: 2,
  ...overrides,
});

/** A lock in memory: one holder per group, as the advisory lock; `lost` makes lockAlive throw. */
const memoryLock = () => {
  const held = new Set<ExclusiveGroup>();
  const lock: ExclusiveLock & { held: Set<ExclusiveGroup>; lost: boolean } = {
    held,
    lost: false,
    async run(group, work) {
      if (held.has(group)) throw new ExclusiveBusyError(group);
      held.add(group);
      try {
        return await work(() =>
          lock.lost ? Promise.reject(new ExclusiveLockLostError(group)) : Promise.resolve(),
        );
      } finally {
        held.delete(group);
      }
    },
    close: () => Promise.resolve(),
  };
  return lock;
};

const exclusiveJob = (handle: () => Promise<void>) =>
  defineJob({ name: 'test.exclusive', exclusive: 'data-destruction', handle });

describe('exclusive jobs (P-1286)', () => {
  test('an exclusive job runs holding its group lock, and the lock is free after, also after an error', async () => {
    const lock = memoryLock();
    const seen: boolean[] = [];
    const job = exclusiveJob(
      () => (seen.push(lock.held.has('data-destruction')), Promise.resolve()),
    );
    const { deps } = fakeDeps([catalogueRow(job.name)]);
    expect(await runAttempt(job, attempt(), { ...deps, exclusiveLock: lock })).toEqual({
      status: 'completed',
      outcome: 'done',
    });
    expect(seen).toEqual([true]);
    expect(lock.held.size).toBe(0);
    const failing = exclusiveJob(() => Promise.reject(new Error('purge failed')));
    const second = fakeDeps([catalogueRow(failing.name)]);
    expect(
      await runAttempt(failing, attempt(), { ...second.deps, exclusiveLock: lock }),
    ).toMatchObject({ status: 'failed', outcome: 'retry' });
    expect(lock.held.size).toBe(0);
  });

  test('while another attempt holds the lock: no run, a quiet retry, nothing reported', async () => {
    const lock = memoryLock();
    lock.held.add('data-destruction');
    let runs = 0;
    const job = exclusiveJob(() => ((runs += 1), Promise.resolve()));
    const { deps, logger, reporter, notifier } = fakeDeps([catalogueRow(job.name)]);
    expect(await runAttempt(job, attempt(), { ...deps, exclusiveLock: lock })).toEqual({
      status: 'failed',
      outcome: 'retry',
    });
    expect(runs).toBe(0);
    expect(reporter.captured).toEqual([]);
    expect(notifier.failures).toEqual([]);
    expect(logger.lines.at(-1)).toMatchObject({
      level: 'info',
      message: 'job deferred: another attempt of its group is running',
    });
  });

  test('busy on the last attempt is a failure like any other: reported and notified', async () => {
    const lock = memoryLock();
    lock.held.add('data-destruction');
    const job = exclusiveJob(() => Promise.resolve());
    const { deps, reporter, notifier } = fakeDeps([catalogueRow(job.name)]);
    expect(
      await runAttempt(job, attempt({ retryCount: 2 }), { ...deps, exclusiveLock: lock }),
    ).toEqual({ status: 'failed', outcome: 'exhausted' });
    expect(reporter.captured).toHaveLength(1);
    expect(notifier.failures).toHaveLength(1);
  });

  test('a job that is not exclusive takes no lock', async () => {
    const lock = memoryLock();
    lock.held.add('data-destruction');
    const job = defineJob({ name: 'test.plain', handle: () => Promise.resolve() });
    const { deps } = fakeDeps([catalogueRow(job.name)]);
    expect(await runAttempt(job, attempt(), { ...deps, exclusiveLock: lock })).toMatchObject({
      status: 'completed',
    });
  });

  test('the runner refuses to start exclusive jobs without their lock', async () => {
    const job = exclusiveJob(() => Promise.resolve());
    const { deps } = fakeDeps([catalogueRow(job.name)]);
    await expect(
      startRunner({} as Queue, [job], {
        ...deps,
        catalogue: memoryCatalogue([catalogueRow(job.name)]),
        pending: [],
      }),
    ).rejects.toThrow('need their lock on a direct connection');
  });

  test('a lock lost mid-run stops retention.purge before its next part: a retry, reported', async () => {
    const lock = memoryLock();
    const ran: string[] = [];
    const part = (name: string, after?: () => void) => ({
      name,
      owner: 'test',
      run: () => (ran.push(name), after?.(), Promise.resolve({})),
    });
    const job = createRetentionPurge([part('first', () => (lock.lost = true)), part('second')]);
    const { deps, reporter, notifier } = fakeDeps([catalogueRow(job.name)]);
    expect(await runAttempt(job, attempt(), { ...deps, exclusiveLock: lock })).toEqual({
      status: 'failed',
      outcome: 'retry',
    });
    expect(ran).toEqual(['first']);
    expect(reporter.captured.map(({ error }) => error)).toEqual([
      new ExclusiveLockLostError('data-destruction'),
    ]);
    expect(notifier.failures).toEqual([]);
  });

  test('a job that is not exclusive gets no lockAlive', async () => {
    let seen: unknown = 'unset';
    const job = defineJob({
      name: 'test.plain',
      handle: (_payload, context) => ((seen = context.lockAlive), Promise.resolve()),
    });
    const { deps } = fakeDeps([catalogueRow(job.name)]);
    await runAttempt(job, attempt(), { ...deps, exclusiveLock: memoryLock() });
    expect(seen).toBeUndefined();
  });

  test('the data-destruction group is the nightly jobs that destroy the same data, and only those', () => {
    // P-1286 and P-1300 (TRX-1074): a job joins only with a ruling; the frequent purges stay out
    // on purpose (see P-1300's entry).
    expect(
      jobs
        .filter((job) => job.exclusive === 'data-destruction')
        .map((job) => job.name)
        .sort(),
    ).toEqual([
      'erasure.run',
      // P-1368 (TRX-1143): it deletes faces at AWS (coordinator, 31 Dec 2026).
      'faces.reconcile',
      'media.evidence_purge',
      'retention.purge',
      'sensitive.erase',
    ]);
    expect(jobs.filter((job) => job.exclusive && job.exclusive !== 'data-destruction')).toEqual([]);
  });

  test('a pooled URL cannot carry the lock: every run is refused without running or connecting', async () => {
    for (const url of [
      POOLED_URL,
      'postgres://u:p@db.example.test:6432/db',
      'postgres://u:p@db.example.test/db?pgbouncer=true',
      'not a url',
    ]) {
      expect(isPooledDatabaseUrl(url)).toBe(true);
      const lock = createExclusiveLock({ url });
      expect(lock.unavailable).toBe(POOLED_LOCK_URL_REASON);
      let ran = false;
      const refused = lock.run('data-destruction', () => ((ran = true), Promise.resolve()));
      await expect(refused).rejects.toBeInstanceOf(ExclusiveLockUnavailableError);
      await expect(refused).rejects.toMatchObject({
        code: 'exclusive_lock_unavailable',
        group: 'data-destruction',
      });
      expect(ran).toBe(false);
      await lock.close();
    }
    for (const url of [
      'postgres://u:p@ep-cool-name-123456.eu-central-1.aws.neon.tech/db',
      'postgres://u:p@localhost:5432/db',
    ]) {
      expect(isPooledDatabaseUrl(url)).toBe(false);
    }
  });

  test('on a pooled URL the worker starts, logs the setting, and refuses and alerts the exclusive jobs only', async () => {
    const exclusive = exclusiveJob(() => Promise.reject(new Error('must not run')));
    const plain = defineJob({ name: 'test.plain', handle: () => Promise.resolve() });
    const rows = [catalogueRow(exclusive.name), catalogueRow(plain.name)];
    const { deps, logger, reporter, notifier } = fakeDeps(rows);
    const { queue, handlers } = fakeQueue();
    await startRunner(queue, [exclusive, plain], {
      ...deps,
      catalogue: memoryCatalogue(rows),
      pending: [],
      exclusiveLock: createExclusiveLock({ url: POOLED_URL }),
    });
    expect(logger.lines.find((line) => line.level === 'error')).toEqual({
      level: 'error',
      message: 'exclusive jobs will not run: fix QUEUE_DATABASE_URL',
      fields: {
        setting: 'QUEUE_DATABASE_URL',
        jobs: [exclusive.name],
        reason: POOLED_LOCK_URL_REASON,
      },
    });
    expect(logger.lines.at(-1)?.message).toBe('worker ready');

    // The first attempt already fails for good: no retry would meet another setting.
    expect(await handlers.get(exclusive.name)?.([attempt()])).toEqual([
      { id: 'job-1', status: 'deadletter' },
    ]);
    expect(notifier.failures).toEqual([
      { job: exclusive.name, jobId: 'job-1', reason: 'exclusive_lock_unavailable' },
    ]);
    expect(reporter.captured).toHaveLength(1);
    expect(logger.lines.at(-2)).toMatchObject({
      level: 'error',
      message: 'job refused: its exclusive lock is unavailable',
      fields: { job: exclusive.name, group: 'data-destruction' },
    });

    // Every other job runs as before.
    expect(await handlers.get(plain.name)?.([attempt({ id: 'job-2' })])).toEqual([
      { id: 'job-2', status: 'completed' },
    ]);
  });
});

import { describe, expect, test } from 'bun:test';
import { createErasureRun } from '../jobs/erasure-run';
import { createRetentionPurge } from '../jobs/retention-purge';
import { runAttempt, type Attempt } from './attempt';
import {
  createExclusiveLock,
  ExclusiveBusyError,
  isPooledDatabaseUrl,
  PooledLockUrlError,
  type ExclusiveGroup,
  type ExclusiveLock,
} from './exclusive-lock';
import { defineJob } from './job';
import { startRunner, type Queue } from './runner';
import { catalogueRow, fakeDeps, memoryCatalogue } from './test-support';

// P-1286 (TRX-1060, GAP-MOD16-48): exclusive jobs run under their group's lock; a busy lock is a
// quiet retry until the retries run out; the lock needs a direct (non-pooled) connection.

const attempt = (overrides: Partial<Attempt> = {}): Attempt => ({
  id: 'job-1',
  data: {},
  retryCount: 0,
  retryLimit: 2,
  ...overrides,
});

/** A lock in memory: one holder per group, as the advisory lock. */
const memoryLock = () => {
  const held = new Set<ExclusiveGroup>();
  const lock: ExclusiveLock & { held: Set<ExclusiveGroup> } = {
    held,
    async run(group, work) {
      if (held.has(group)) throw new ExclusiveBusyError(group);
      held.add(group);
      try {
        return await work();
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

  test('retention.purge and erasure.run are in the data-destruction group', () => {
    const retention = createRetentionPurge([]);
    const erasure = createErasureRun({} as never);
    expect([retention.exclusive, erasure.exclusive]).toEqual([
      'data-destruction',
      'data-destruction',
    ]);
  });

  test('a pooled URL cannot carry the lock: refused before any connection', () => {
    for (const url of [
      'postgres://u:p@ep-cool-name-123456-pooler.eu-central-1.aws.neon.tech/db',
      'postgres://u:p@db.example.test:6432/db',
      'postgres://u:p@db.example.test/db?pgbouncer=true',
      'not a url',
    ]) {
      expect(isPooledDatabaseUrl(url)).toBe(true);
      expect(() => createExclusiveLock({ url })).toThrow(PooledLockUrlError);
    }
    for (const url of [
      'postgres://u:p@ep-cool-name-123456.eu-central-1.aws.neon.tech/db',
      'postgres://u:p@localhost:5432/db',
    ]) {
      expect(isPooledDatabaseUrl(url)).toBe(false);
    }
  });
});

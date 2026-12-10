import { describe, expect, test } from 'bun:test';
import { carryOut, refusalOf, startPollLoop, type RunRequestQueue } from './run-requests';
import { catalogueRow, recordingLogger } from './test-support';

const runnable = catalogueRow('jobs.demo', { runNowAllowed: true });
const catalogue = (row = runnable) => ({ get: () => Promise.resolve(row) });
const run = {
  id: '0190f0aa-0000-7000-8000-000000000001',
  job_name: 'jobs.demo',
  kind: 'run' as const,
  source_job_id: null,
};
const retry = {
  ...run,
  kind: 'retry' as const,
  source_job_id: '0190f0aa-0000-7000-8000-000000000002',
};

const queue = (over: Partial<Record<'send' | 'retry', unknown>> = {}) => {
  const calls: unknown[][] = [];
  const q = {
    send: (...args: unknown[]) => {
      calls.push(['send', ...args]);
      return 'send' in over ? (over.send as () => Promise<unknown>)() : Promise.resolve(args[2]);
    },
    retry: (...args: unknown[]) => {
      calls.push(['retry', ...args]);
      return 'retry' in over
        ? (over.retry as () => Promise<unknown>)()
        : Promise.resolve({ jobs: [], requested: 1, affected: 1 });
    },
  } as unknown as RunRequestQueue;
  return { q, calls };
};

describe('refusalOf', () => {
  test('each catalogue reason, or none', () => {
    expect(refusalOf(undefined)).toContain('no longer in the catalogue');
    expect(refusalOf({ ...runnable, isDestructive: true })).toContain('destructive');
    expect(refusalOf({ ...runnable, runNowAllowed: false })).toContain('cannot be run');
    expect(refusalOf({ ...runnable, isActive: false })).toContain('not active');
    expect(refusalOf(runnable)).toBeNull();
  });
});

describe('carryOut', () => {
  test('a run is sent with the request id as the job id', async () => {
    const { q, calls } = queue();
    expect(await carryOut(run, catalogue(), q)).toEqual({
      status: 'sent',
      sentJobId: run.id,
      detail: null,
    });
    expect(calls).toEqual([['send', 'jobs.demo', {}, { id: run.id }]]);
  });

  test('a retry touches the failed job; a job no longer failed is refused', async () => {
    const { q, calls } = queue();
    expect(await carryOut(retry, catalogue(), q)).toMatchObject({
      status: 'sent',
      sentJobId: retry.source_job_id,
    });
    expect(calls).toEqual([['retry', 'jobs.demo', retry.source_job_id]]);
    const none = queue({ retry: () => Promise.resolve({ jobs: [], requested: 1, affected: 0 }) });
    expect(await carryOut(retry, catalogue(), none.q)).toEqual({
      status: 'refused',
      sentJobId: null,
      detail: 'the job is no longer failed',
    });
  });

  test('the catalogue refuses before the queue is called', async () => {
    const { q, calls } = queue();
    const outcome = await carryOut(run, catalogue({ ...runnable, isActive: false }), q);
    expect(outcome).toEqual({
      status: 'refused',
      sentJobId: null,
      detail: 'this job is not active',
    });
    expect(calls).toEqual([]);
  });

  test('a queue error is failed, by its label only', async () => {
    const error = Object.assign(new Error('payload {"secret":1}'), { code: 'ECONNREFUSED' });
    const { q } = queue({ send: () => Promise.reject(error) });
    const outcome = await carryOut(run, catalogue(), q);
    expect(outcome).toEqual({
      status: 'failed',
      sentJobId: null,
      detail: 'queue error: ECONNREFUSED',
    });
  });
});

describe('startPollLoop', () => {
  test('a failing pass is logged and the next pass still runs; stop ends it', async () => {
    const logger = recordingLogger();
    let passes = 0;
    let resolveThird: () => void = () => {};
    const third = new Promise<void>((resolve) => {
      resolveThird = resolve;
    });
    const loop = startPollLoop({
      name: 'test',
      intervalMs: 1,
      logger,
      pass: () => {
        passes += 1;
        if (passes === 3) resolveThird();
        return passes === 1
          ? Promise.reject(Object.assign(new Error('boom'), { code: '57P01' }))
          : Promise.resolve();
      },
    });
    await third;
    await loop.stop();
    const after = passes;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(passes).toBe(after);
    expect(logger.lines).toEqual([
      { level: 'error', message: 'poll pass failed', fields: { poller: 'test', error: '57P01' } },
    ]);
  });
});

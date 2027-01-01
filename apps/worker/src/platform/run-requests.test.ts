import { describe, expect, test } from 'bun:test';
import {
  carryOut,
  paramsRefusalOf,
  payloadOf,
  refusalOf,
  startPollLoop,
  type Outcome,
  type RunRequest,
  type RunRequestQueue,
} from './run-requests';
import { catalogueRow, recordingLogger } from './test-support';

const runnable = catalogueRow('jobs.demo', { runNowAllowed: true });
const catalogue = (row = runnable) => ({ get: () => Promise.resolve(row) });
const run: RunRequest = {
  id: '0190f0aa-0000-7000-8000-000000000001',
  job_name: 'jobs.demo',
  kind: 'run' as const,
  source_job_id: null,
  params: null,
  requested_by: '0190f0aa-0000-7000-8000-0000000000ad',
  created_ms: Date.parse('2027-01-01T10:00:00Z'),
};
const retry: RunRequest = {
  ...run,
  kind: 'retry' as const,
  source_job_id: '0190f0aa-0000-7000-8000-000000000002',
};

const queue = (over: Partial<Record<'send' | 'retry' | 'findJobs', unknown>> = {}) => {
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
    findJobs: (...args: unknown[]) => {
      calls.push(['findJobs', ...args]);
      return 'findJobs' in over
        ? (over.findJobs as () => Promise<unknown>)()
        : Promise.resolve([{ state: 'failed', startedOn: null }]);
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

describe('the parameters of a request (TRX-181)', () => {
  const range = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z' };
  const verify: RunRequest = { ...run, job_name: 'audit.verify_chain', params: range };

  test('a job that takes none: none is fine, any is refused', () => {
    expect(paramsRefusalOf(run)).toBeNull();
    expect(paramsRefusalOf({ ...run, params: range })).toBe('this job takes no parameters');
  });

  test('audit.verify_chain: only a run whose range parses', () => {
    expect(paramsRefusalOf(verify)).toBeNull();
    for (const bad of [
      { ...verify, params: null },
      { ...verify, kind: 'retry' as const, source_job_id: retry.source_job_id },
      { ...verify, params: { from: range.from } },
      { ...verify, params: { ...range, extra: 1 } },
      { ...verify, params: { from: 'yesterday', to: range.to } },
    ]) {
      expect(paramsRefusalOf(bad)).not.toBeNull();
    }
    expect(paramsRefusalOf({ ...verify, params: null })).toContain('POST /audit/chain-runs');
  });

  test('the payload is the range and who asked; a job without parameters gets nothing', () => {
    expect(payloadOf(run)).toEqual({});
    expect(payloadOf(verify)).toEqual({ ...range, requested_by: run.requested_by });
  });

  test('a refused request is never sent', async () => {
    const { q, calls } = queue();
    const verifyRow = catalogueRow('audit.verify_chain', { runNowAllowed: true });
    expect(await carryOut({ ...verify, params: null }, catalogue(verifyRow), q)).toMatchObject({
      status: 'refused',
      sentJobId: null,
    });
    expect(calls).toEqual([]);
    await carryOut(verify, catalogue(verifyRow), q);
    expect(calls).toEqual([
      ['send', 'audit.verify_chain', { ...range, requested_by: run.requested_by }, { id: run.id }],
    ]);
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

  // P-1404 (TRX-1179): the queue is a separate connection, so a pass whose transaction rolled back
  // after its retry leaves the request pending and the job retried. The next pass's retry finds
  // nothing failed; the job's state tells a retry since the request from a job that ran before it.
  test('a retry that finds the job retried since the request records sent; otherwise refused', async () => {
    const zero = () => Promise.resolve({ jobs: [], requested: 1, affected: 0 });
    const since = new Date(retry.created_ms + 60_000);
    const before = new Date(retry.created_ms - 60_000);
    const sent: Outcome = { status: 'sent', sentJobId: retry.source_job_id ?? '', detail: null };
    const refused: Outcome = {
      status: 'refused',
      sentJobId: null,
      detail: 'the job is no longer failed',
    };
    const cases: [unknown[], Outcome][] = [
      [[{ state: 'retry', startAfter: since, startedOn: before }], sent],
      [[{ state: 'retry', startAfter: before, startedOn: before }], refused],
      [[{ state: 'created', startAfter: since, startedOn: null }], refused],
      [[{ state: 'active', startedOn: since }], sent],
      [[{ state: 'completed', startedOn: since }], sent],
      [[{ state: 'completed', startedOn: before }], refused],
      [[{ state: 'active', startedOn: null }], refused],
      [[{ state: 'cancelled', startedOn: since }], refused],
      [[], refused],
    ];
    for (const [jobs, expected] of cases) {
      const { q, calls } = queue({ retry: zero, findJobs: () => Promise.resolve(jobs) });
      expect(await carryOut(retry, catalogue(), q)).toEqual(expected);
      expect(calls[1]).toEqual(['findJobs', 'jobs.demo', { id: retry.source_job_id }]);
    }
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

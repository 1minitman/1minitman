import { describe, expect, test } from 'vitest';
import {
  canRetry,
  canRun,
  filterJobs,
  isFailing,
  jobStatus,
  lastError,
  lastRunText,
  queueText,
  runDuration,
  runnable,
  statusText,
  tookText,
  type Job,
} from './jobs';

const NOW = Date.parse('2026-12-10T21:14:00.000Z');
const RUN = '00000000-0000-4000-8000-0000000000f1';
type Run = NonNullable<Job['last_run']>;
const run = (change: Partial<Run> = {}): Run => ({
  id: RUN,
  state: 'completed',
  created_on: '2026-12-10T21:00:00.000Z',
  started_on: '2026-12-10T21:00:01.000Z',
  completed_on: '2026-12-10T21:00:39.000Z',
  duration_ms: 38_000,
  retry_count: 0,
  error: null,
  ...change,
});
const job = (change: Partial<Job> = {}): Job => ({
  name: 'stats.refresh',
  schedule: 'Every 15 minutes',
  cron: '*/15 * * * *',
  description: 'Refreshes the dashboard numbers.',
  module: 'MOD-17',
  run_now_allowed: true,
  is_destructive: false,
  is_active: true,
  runs_available: true,
  last_run: run(),
  counts_24h: { created: 0, retry: 0, active: 0, completed: 96, cancelled: 0, failed: 0 },
  pending_request: null,
  ...change,
});
const failed = run({ state: 'failed', error: 'timed out talking to the store' });

describe('rule 17', () => {
  test('only an allowed, safe, active job runs', () => {
    expect(runnable(job())).toBe(true);
    expect(runnable(job({ run_now_allowed: false }))).toBe(false);
    expect(runnable(job({ is_destructive: true }))).toBe(false);
    expect(runnable(job({ is_active: false }))).toBe(false);
  });

  test('not while a request waits; retry only a failed last run (GAP-MOD02-92, -94)', () => {
    const waiting = job({
      pending_request: {
        id: RUN,
        job_name: 'stats.refresh',
        kind: 'run',
        source_job_id: null,
        status: 'pending',
        requested_by: RUN,
        created_at: '2026-12-10T21:10:00.000Z',
        handled_at: null,
        sent_job_id: null,
        detail: null,
      },
    });
    expect(canRun(job())).toBe(true);
    expect(canRun(waiting)).toBe(false);
    expect(canRetry(job())).toBe(false);
    expect(canRetry(job({ last_run: failed }))).toBe(true);
    expect(canRetry(job({ last_run: failed, is_destructive: true }))).toBe(false);
  });
});

describe('status (GAP-MOD02-90)', () => {
  test('the first that holds', () => {
    expect(jobStatus(job({ is_active: false, last_run: failed }))).toBe('off');
    expect(jobStatus(job({ runs_available: false }))).toBe('unknown');
    expect(jobStatus(job({ last_run: failed }))).toBe('failing');
    expect(jobStatus(job({ counts_24h: { failed: 2 } }))).toBe('failed_runs');
    expect(jobStatus(job({ last_run: run({ state: 'active' }) }))).toBe('running');
    expect(jobStatus(job())).toBe('healthy');
    expect(jobStatus(job({ last_run: null, counts_24h: {} }))).toBe('healthy');
    expect(statusText(job({ counts_24h: { failed: 2 } }))).toBe('Failed runs in 24 h: 2');
    expect(statusText(job({ counts_24h: {} }))).toBe('Healthy');
  });

  test('queued (created + retry) · running · failed', () => {
    expect(queueText({ created: 2, retry: 1, active: 2, failed: 3 })).toBe('3 · 2 · 3');
    expect(queueText({})).toBe('0 · 0 · 0');
  });

  test('the last error only when the last run failed', () => {
    expect(lastError(job({ last_run: failed }))).toBe('timed out talking to the store');
    expect(lastError(job({ last_run: run({ error: 'old' }) }))).toBeNull();
    expect(lastError(job({ last_run: { ...failed, error: null } }))).toBeNull();
    expect(isFailing(job({ last_run: null }))).toBe(false);
  });
});

describe('times', () => {
  test('durations', () => {
    expect(runDuration(640)).toBe('640 ms');
    expect(runDuration(4_200)).toBe('4.2 s');
    expect(runDuration(124_000)).toBe('2 min 4 s');
    expect(runDuration(120_000)).toBe('2 min');
  });

  test('the last run: when, and how long or running', () => {
    expect(lastRunText(job(), NOW)).toEqual({ when: '13 min ago', how: '38 s' });
    expect(
      lastRunText(job({ last_run: run({ state: 'active', duration_ms: null }) }), NOW),
    ).toEqual({ when: '13 min ago', how: 'running' });
    expect(
      lastRunText(job({ last_run: run({ started_on: null, duration_ms: null }) }), NOW),
    ).toEqual({ when: '14 min ago', how: '' });
    expect(lastRunText(job({ last_run: null }), NOW)).toEqual({ when: '—', how: '' });
    expect(lastRunText(job({ runs_available: false }), NOW)).toEqual({ when: '—', how: '' });
  });

  test('"Last run took" for the dialog (GAP-MOD02-93)', () => {
    expect(tookText(job())).toBe('Last run took 38 s.');
    expect(tookText(job({ last_run: null }))).toBe('');
    expect(tookText(job({ last_run: run({ duration_ms: null }) }))).toBe('');
  });
});

describe('filters', () => {
  test('all A to Z, failing, can run now', () => {
    const rows = [
      job({ name: 'vendor.health' }),
      job({ name: 'billing.sync', last_run: failed }),
      job({ name: 'erasure.run', is_destructive: true, run_now_allowed: false }),
    ];
    expect(filterJobs(rows, 'all').map((r) => r.name)).toEqual([
      'billing.sync',
      'erasure.run',
      'vendor.health',
    ]);
    expect(filterJobs(rows, 'failing').map((r) => r.name)).toEqual(['billing.sync']);
    expect(filterJobs(rows, 'runnable').map((r) => r.name)).toEqual([
      'billing.sync',
      'vendor.health',
    ]);
  });
});

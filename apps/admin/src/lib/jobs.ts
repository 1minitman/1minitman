import type {
  AdminJobRunRequestSchema,
  AdminJobSchema,
  JOB_RUN_STATES,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { relativeTime } from './console-shell';
import { t, type MessageKey } from './i18n';

// The A31j jobs (MOD-02-ADM-02b): pure helpers. Only a job that may run on demand, is not
// destructive and is on can be run or retried (rule 17); each is a request the worker carries
// out (202). Status, counts and the last error come from the catalogue row (GAP-MOD02-90).

/** A catalogue row; the counts are partial as the generated client types them. */
export type Job = Omit<z.infer<typeof AdminJobSchema>, 'counts_24h'> & {
  counts_24h: Partial<Record<(typeof JOB_RUN_STATES)[number], number>>;
};
export type JobRunRequest = z.infer<typeof AdminJobRunRequestSchema>;

export const JOB_FILTERS = ['all', 'failing', 'runnable'] as const;
export type JobFilter = (typeof JOB_FILTERS)[number];

/** Rule 17: the jobs an admin may start from here. */
export const runnable = (job: Pick<Job, 'run_now_allowed' | 'is_destructive' | 'is_active'>) =>
  job.run_now_allowed && !job.is_destructive && job.is_active;

export const isFailing = (job: Pick<Job, 'last_run'>) => job.last_run?.state === 'failed';

/** "Run now" is offered while nothing is already asked for (GAP-MOD02-94). */
export const canRun = (job: Job) => runnable(job) && job.pending_request === null;

/** "Retry" is offered on a failed last run of a runnable job (GAP-MOD02-92). */
export const canRetry = (job: Job) => canRun(job) && isFailing(job);

export const filterJobs = (rows: readonly Job[], filter: JobFilter) =>
  [...rows]
    .sort((a, b) => a.name.localeCompare(b.name))
    .filter((job) =>
      filter === 'all' ? true : filter === 'failing' ? isFailing(job) : runnable(job),
    );

export type JobStatus = 'off' | 'unknown' | 'failing' | 'failed_runs' | 'running' | 'healthy';

/** One status per job, the first that holds (GAP-MOD02-90). */
export const jobStatus = (job: Job): JobStatus => {
  if (!job.is_active) return 'off';
  if (!job.runs_available) return 'unknown';
  if (isFailing(job)) return 'failing';
  if ((job.counts_24h.failed ?? 0) > 0) return 'failed_runs';
  if (job.last_run?.state === 'active') return 'running';
  return 'healthy';
};

const STATUS_LABEL: Record<JobStatus, MessageKey> = {
  off: 'admin.jobs.status_off',
  unknown: 'admin.jobs.status_unknown',
  failing: 'admin.jobs.status_failing',
  failed_runs: 'admin.jobs.status_failed_runs',
  running: 'admin.jobs.status_running',
  healthy: 'admin.jobs.status_healthy',
};

export const statusText = (job: Job) =>
  t(STATUS_LABEL[jobStatus(job)], { count: job.counts_24h.failed ?? 0 });

/** "Queued · running · failed" over 24 hours: queued counts `created` and `retry`. */
export const queueText = (counts: Job['counts_24h']) =>
  [(counts.created ?? 0) + (counts.retry ?? 0), counts.active ?? 0, counts.failed ?? 0].join(' · ');

/** "4.2 s", "2 min 4 s", "640 ms". */
export const runDuration = (ms: number) => {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${(Math.round(ms / 100) / 10).toLocaleString('en-US')} s`;
  const seconds = Math.round(ms / 1_000);
  const rest = seconds % 60;
  return rest === 0
    ? `${Math.floor(seconds / 60)} min`
    : `${Math.floor(seconds / 60)} min ${rest} s`;
};

/** When the last run started (or was queued), and how long it took or that it runs now. */
export const lastRunText = (job: Job, now = Date.now()) => {
  const run = job.last_run;
  if (!job.runs_available || run === null) return { when: '—', how: '' };
  const when = relativeTime(run.started_on ?? run.created_on, now);
  if (run.state === 'active') return { when, how: t('admin.jobs.running') };
  return { when, how: run.duration_ms === null ? '' : runDuration(run.duration_ms) };
};

/** The last run's failure message, only when it failed (GAP-MOD02-90). */
export const lastError = (job: Pick<Job, 'last_run'>) =>
  isFailing(job) ? (job.last_run?.error ?? null) : null;

/** "Last run took 38 s." for the run dialog, when known (GAP-MOD02-93). */
export const tookText = (job: Pick<Job, 'last_run'>) =>
  job.last_run?.duration_ms === null || job.last_run === null
    ? ''
    : t('admin.jobs.last_took', { duration: runDuration(job.last_run.duration_ms) });

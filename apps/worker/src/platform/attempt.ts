import type { Catalogue } from './catalogue';
import {
  ExclusiveBusyError,
  ExclusiveLockUnavailableError,
  type ExclusiveLock,
} from './exclusive-lock';
import type { FailureNotifier, JobFailureReason } from './failure-notifier';
import { storableOutput, type JobContext, type JobDefinition, type JobOutput } from './job';
import { errorLabel } from './logger';
import type { ErrorReporter, FailureTags } from './reporter';

/** One claimed attempt, as pg-boss hands it over (`includeMetadata`). */
export interface Attempt {
  id: string;
  data: unknown;
  /** 0 on the first attempt, then one more per retry. */
  retryCount: number;
  retryLimit: number;
  signal?: AbortSignal;
}

/** What the attempt became. `status` is what pg-boss is told. */
export type AttemptOutcome =
  | { status: 'completed'; outcome: 'done' | 'skipped_inactive'; output?: JobOutput }
  | { status: 'failed'; outcome: 'retry' | 'exhausted' }
  | { status: 'deadletter'; outcome: 'invalid_payload' | 'exclusive_lock_unavailable' };

export interface AttemptDeps {
  catalogue: Pick<Catalogue, 'get'>;
  context: Omit<JobContext, 'signal'>;
  reporter: ErrorReporter;
  notifier: FailureNotifier;
  /**
   * Run before each handler: reads the settings a run uses (P-1006: the Redis publish timeout).
   * It must never throw.
   */
  beforeRun?: (context: Omit<JobContext, 'signal'>) => Promise<void>;
  /** P-1286: the lock of the jobs that set `exclusive`; the runner refuses to start them without it. */
  exclusiveLock?: ExclusiveLock;
}

/** A payload that does not match the job's schema. Never retried. */
export class InvalidPayloadError extends Error {
  override readonly name = 'InvalidPayloadError';
}

const raiseFailure = async (deps: AttemptDeps, tags: FailureTags, reason: JobFailureReason) => {
  const { job, job_id: jobId } = tags;
  try {
    const { notified } = await deps.notifier.jobFailed({ job, jobId, reason });
    deps.context.logger.info('job failure notified', { job, id: jobId, reason, notified });
  } catch (error) {
    // The failure itself is already logged and reported; a lost notification must not hide it.
    deps.context.logger.error('job failure notification not written', {
      job,
      id: jobId,
      attempt: tags.attempt,
      error: errorLabel(error),
    });
    deps.reporter.capture(error, tags);
  }
};

/**
 * Runs one attempt of a job under the catalogue's rules (MOD-00 plan section 4.2):
 * 1. only when `worker_jobs.is_active` is true (checked when the attempt starts);
 * 2. a malformed payload fails at once, without retry (REP-038);
 * 3. a thrown error is logged, sent to Sentry and retried with backoff by the queue; a failed
 *    catalogue read counts as a failed attempt in the same way;
 * 4. the attempt that exhausts the retries raises the `job.failed` console notification.
 */
export const runAttempt = async (
  job: JobDefinition,
  attempt: Attempt,
  deps: AttemptDeps,
): Promise<AttemptOutcome> => {
  const { logger } = deps.context;
  const fields = { job: job.name, id: attempt.id, attempt: attempt.retryCount };
  const tags: FailureTags = { job: job.name, job_id: attempt.id, attempt: attempt.retryCount };

  /** Rule 3 and 4: log, report, then retry or, on the last attempt, notify. */
  const fail = async (error: unknown, stage: 'catalogue' | 'handler'): Promise<AttemptOutcome> => {
    const exhausted = attempt.retryCount >= attempt.retryLimit;
    logger.error(exhausted ? 'job failed: retries exhausted' : 'job failed: will retry', {
      ...fields,
      stage,
      retry_limit: attempt.retryLimit,
      error: errorLabel(error),
    });
    deps.reporter.capture(error, tags);
    if (!exhausted) return { status: 'failed', outcome: 'retry' };
    await raiseFailure(deps, tags, 'retries_exhausted');
    return { status: 'failed', outcome: 'exhausted' };
  };

  let row: Awaited<ReturnType<AttemptDeps['catalogue']['get']>>;
  try {
    row = await deps.catalogue.get(job.name);
  } catch (error) {
    return fail(error, 'catalogue');
  }
  if (!row?.isActive) {
    logger.info('job skipped: not active in the catalogue', fields);
    return { status: 'completed', outcome: 'skipped_inactive' };
  }

  let payload: object = {};
  if (job.payload) {
    const parsed = job.payload.safeParse(attempt.data ?? {});
    if (!parsed.success) {
      // Paths only: the values may be what must never be logged.
      const paths = parsed.error.issues.map((issue) => issue.path.join('.') || '(root)');
      const error = new InvalidPayloadError(`Invalid payload for ${job.name}: ${paths.join(', ')}`);
      logger.error('job payload rejected', { ...fields, paths });
      deps.reporter.capture(error, tags);
      await raiseFailure(deps, tags, 'invalid_payload');
      return { status: 'deadletter', outcome: 'invalid_payload' };
    }
    payload = parsed.data;
  }

  const started = performance.now();
  const handle = async (lockAlive?: () => Promise<void>) => {
    await deps.beforeRun?.(deps.context);
    return job.handle(payload, {
      ...deps.context,
      signal: attempt.signal,
      lastAttempt: attempt.retryCount >= attempt.retryLimit,
      ...(lockAlive ? { lockAlive } : {}),
    });
  };
  // P-1333: the handler's output; only a retention output's counts are stored on the job.
  let output: JobOutput | void;
  try {
    if (!job.exclusive) output = await handle();
    else if (!deps.exclusiveLock) throw new Error(`${job.name} is exclusive and no lock is wired`);
    else output = await deps.exclusiveLock.run(job.exclusive, (lockAlive) => handle(lockAlive));
  } catch (error) {
    // P-1286: another attempt of the group is running. The queue retries this one; it is no
    // failure to report until the retries run out.
    if (error instanceof ExclusiveBusyError && attempt.retryCount < attempt.retryLimit) {
      logger.info('job deferred: another attempt of its group is running', {
        ...fields,
        group: error.group,
      });
      return { status: 'failed', outcome: 'retry' };
    }
    // P-1286: the lock cannot be taken on this worker's URL (a pooler). The job did not run; a
    // retry would meet the same setting, so it fails now and raises `job.failed`.
    if (error instanceof ExclusiveLockUnavailableError) {
      logger.error('job refused: its exclusive lock is unavailable', {
        ...fields,
        group: error.group,
        reason: error.reason,
      });
      deps.reporter.capture(error, tags);
      await raiseFailure(deps, tags, 'exclusive_lock_unavailable');
      return { status: 'deadletter', outcome: 'exclusive_lock_unavailable' };
    }
    return fail(error, 'handler');
  }
  logger.info('job done', { ...fields, duration_ms: Math.round(performance.now() - started) });
  const stored = storableOutput(output);
  return { status: 'completed', outcome: 'done', ...(stored ? { output: stored } : {}) };
};

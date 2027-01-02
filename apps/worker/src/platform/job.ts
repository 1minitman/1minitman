import type { Database } from '@1minitman/db';
import type { z } from 'zod';
import type { ExclusiveGroup } from './exclusive-lock';
import type { Logger } from './logger';

/** What every job handler receives. Jobs depend on this, never on concrete clients. */
export interface JobContext {
  database: Database;
  logger: Logger;
  /** Aborted when the worker stops (SIGTERM) or the attempt expires: stop at the next safe point. */
  signal?: AbortSignal;
  /**
   * P-1286: an exclusive job's check that it still holds its group's lock, called between batches;
   * throws once the lock is lost, so the attempt fails and is retried. Absent on other jobs.
   */
  lockAlive?: () => Promise<void>;
  /**
   * P-1467: this is the attempt that exhausts the retries (a failure now is not retried). A job may
   * then settle a step that keeps failing, as liveness.template sends its session to a person.
   * Absent when the runner does not know (a direct call): treat as not the last.
   */
  lastAttempt?: boolean;
}

/**
 * A background job. Names come from the job catalogue (`worker_jobs`, Technical Reference 11).
 * Payloads are stored in the queue tables for retries and audit: carry ids only, never secrets,
 * tokens, codes or personal data. The handler loads what it needs by id.
 *
 * The schedule is not here: `worker_jobs.cron` is the one source (TRX-049), read by the runner.
 * Every handler is idempotent: a retry or a second run must change nothing that the first did.
 */
export interface JobDefinition<Payload extends object = object> {
  name: string;
  /**
   * Shape of the payload. A payload that does not match fails the job at once, without retry
   * (REP-038). Jobs without a payload leave this out and receive `{}`.
   */
  payload?: z.ZodType<Payload>;
  /**
   * How long one attempt may run before the queue expires it and the handler's `signal` aborts,
   * in seconds. Absent: the pg-boss default (15 minutes). A job that holds a lease sets this
   * below the lease (TRX-118), so an attempt is stopped before another can take its work over.
   */
  expireInSeconds?: number;
  /**
   * P-1286 (TRX-1060): never run at the same time as another attempt of the group, this job's
   * own included: the attempt runs under the group's lock (`platform/exclusive-lock.ts`) and is
   * retried by the queue while another holds it.
   */
  exclusive?: ExclusiveGroup;
  /**
   * P-1333 (TRX-1107; GAP-MOD16-56): what the handler resolves with is stored as the completed
   * job's pg-boss `output` (`pgboss.job.output`), so a read can show what the last run did. Counts
   * and ids only, never row data: the output is kept with the job.
   */
  handle(payload: Payload, context: JobContext): Promise<JobOutput | void>;
}

/** A completed job's output: plain JSON (P-1333). */
export type JobOutput = Record<string, unknown>;

/**
 * P-1333 (GAP-MOD16-56): the output a retention job completes with, the rows it affected per
 * retention registry rule (`RETENTION_REGISTRY` ids). The Retention read shows each rule's count
 * for the job's last completed run.
 */
export interface RetentionOutput extends JobOutput {
  rows_affected: Record<string, number>;
}

/**
 * The output to store for a handler's result, or undefined. Only a retention output is stored,
 * rebuilt from its whole non-negative counts: a handler that happens to resolve with anything
 * else (a row, a message) never has it written to the queue.
 */
export const storableOutput = (result: unknown): RetentionOutput | undefined => {
  if (!result || typeof result !== 'object') return undefined;
  const rows = (result as { rows_affected?: unknown }).rows_affected;
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return undefined;
  const counts: Record<string, number> = {};
  for (const [rule, value] of Object.entries(rows)) {
    if (/^[a-z0-9_]{1,60}$/.test(rule) && Number.isSafeInteger(value) && (value as number) >= 0) {
      counts[rule] = value as number;
    }
  }
  return { rows_affected: counts };
};

/**
 * pg-boss's default expiry for one attempt (15 minutes), in milliseconds: what bounds a call a job
 * makes without a timeout of its own, since the handler's `signal` aborts it then. P-1397 gives it
 * as the idle allowance of the transactions that still make such a call inside (each marked with
 * the task that moves the call out).
 */
export const DEFAULT_JOB_EXPIRY_MS = 15 * 60_000;

export const defineJob = <Payload extends object = object>(job: JobDefinition<Payload>) => job;

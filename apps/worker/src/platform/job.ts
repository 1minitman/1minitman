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
  handle(payload: Payload, context: JobContext): Promise<void>;
}

export const defineJob = <Payload extends object = object>(job: JobDefinition<Payload>) => job;

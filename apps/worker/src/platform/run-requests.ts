import { JOB_RUN_PARAMS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import type { PgBoss } from 'pg-boss';
import { catalogueOn, type Catalogue, type CatalogueRow } from './catalogue';
import { errorLabel, type Logger } from './logger';

/*
 * "Run now" and "Retry" from the Jobs page (MOD-02-WRK-02; GAP-MOD02-24, GAP-MOD02-31, TRX-136,
 * TRX-138). The API writes a pending `job_run_requests` row; this poller claims pending rows,
 * oldest first, with FOR UPDATE SKIP LOCKED (two replicas never take the same row), carries each
 * out on the queue and records the outcome with a system audit row in the same transaction.
 */

/** Rows claimed per pass, each in its own short transaction (TRX-138 A). */
export const RUN_REQUEST_BATCH = 10;
/** Pause between passes (TRX-138 A): a fixed constant beside pg-boss's own polling. */
export const RUN_REQUEST_INTERVAL_MS = 5_000;
/** The audit target, as the API writes it when the request is filed. */
export const RUN_REQUEST_TARGET = 'job_run_requests';
export const RUN_REQUEST_ACTIONS = {
  sent: 'job.run_request.sent',
  refused: 'job.run_request.refused',
  failed: 'job.run_request.failed',
} as const;

/** The queue calls the poller makes. */
export type RunRequestQueue = Pick<PgBoss, 'send' | 'retry' | 'findJobs'>;

export interface RunRequest {
  id: string;
  job_name: string;
  kind: 'run' | 'retry';
  source_job_id: string | null;
  /** A run's parameters (migration 0040, TRX-181); null for a job that takes none. */
  params: Record<string, unknown> | null;
  requested_by: string;
  /**
   * When the request was filed, in epoch milliseconds (P-1404: a retry that finds the job no longer
   * failed). A number, because the worker pool reads timestamps as text.
   */
  created_ms: number;
}

export type Outcome =
  | { status: 'sent'; sentJobId: string; detail: null }
  | { status: 'refused' | 'failed'; sentJobId: null; detail: string };

/** Why the catalogue no longer allows the request, or null (the API's own check, again). */
export const refusalOf = (row: CatalogueRow | undefined): string | null => {
  if (!row) return 'the job is no longer in the catalogue';
  if (row.isDestructive) return 'a destructive job is never run on demand';
  if (!row.runNowAllowed) return 'this job cannot be run on demand';
  if (!row.isActive) return 'this job is not active';
  return null;
};

/**
 * Why a request's parameters are refused, or null (TRX-181; the API's own check, again). A job in
 * `JOB_RUN_PARAMS` needs a run whose parameters parse; every other job takes none.
 */
export const paramsRefusalOf = (request: RunRequest): string | null => {
  const rule = JOB_RUN_PARAMS[request.job_name];
  if (!rule) return request.params === null ? null : 'this job takes no parameters';
  if (request.kind !== 'run' || request.params === null) {
    return `this job runs only with parameters, from ${rule.filedBy}`;
  }
  return rule.schema.safeParse(request.params).success ? null : 'the parameters are not valid';
};

/** The run's payload: its parameters and who asked, or nothing for a job that takes none. */
export const payloadOf = (request: RunRequest): object =>
  request.params === null ? {} : { ...request.params, requested_by: request.requested_by };

/**
 * P-1404 (TRX-1179): whether a job the retry no longer found failed was retried after the request
 * was filed. The queue is a separate connection (the queue login), so a pass whose transaction
 * rolled back after its retry leaves the request pending and the job retried; the next pass finds
 * it so and records `sent`, as the first would have. pg-boss's retry moves a job to `retry` with
 * `start_after` no earlier than that moment, so a job waiting in `retry` since the request, or one
 * started since it (`active`, `completed`), was retried after it. A job retried before the request
 * was filed, one gone from the queue, or any other state stays refused.
 */
const retriedSince = async (
  queue: RunRequestQueue,
  request: RunRequest,
  jobId: string,
): Promise<boolean> => {
  const [job] = await queue.findJobs(request.job_name, { id: jobId });
  if (!job) return false;
  const since = (at: Date | string | null) =>
    at !== null && new Date(at).getTime() >= request.created_ms;
  if (job.state === 'retry') return since(job.startAfter);
  if (job.state !== 'active' && job.state !== 'completed') return false;
  return since(job.startedOn);
};

/**
 * Carries out one request (TRX-138 B). A run is sent with the request's id as the job id, so a
 * repeat after a lost commit inserts nothing; a retry touches only a job that is still failed. A
 * queue error is recorded by its label only, never its message (it can quote a payload).
 */
export const carryOut = async (
  request: RunRequest,
  catalogue: Pick<Catalogue, 'get'>,
  queue: RunRequestQueue,
): Promise<Outcome> => {
  const refusal = refusalOf(await catalogue.get(request.job_name)) ?? paramsRefusalOf(request);
  if (refusal) return { status: 'refused', sentJobId: null, detail: refusal };
  try {
    if (request.kind === 'run') {
      await queue.send(request.job_name, payloadOf(request), { id: request.id });
      return { status: 'sent', sentJobId: request.id, detail: null };
    }
    const sourceJobId = request.source_job_id ?? '';
    const result = await queue.retry(request.job_name, sourceJobId);
    if (result.affected === 0 && !(await retriedSince(queue, request, sourceJobId))) {
      return { status: 'refused', sentJobId: null, detail: 'the job is no longer failed' };
    }
    return { status: 'sent', sentJobId: sourceJobId, detail: null };
  } catch (error) {
    return { status: 'failed', sentJobId: null, detail: `queue error: ${errorLabel(error)}` };
  }
};

export interface RunRequestDeps {
  database: Database;
  queue: RunRequestQueue;
  batchSize?: number;
  /**
   * Tests only (P-1460): claims among these rows alone, so a test never takes a row another suite
   * left due on a shared database. Set only by test code, never from settings; absent, every row.
   */
  onlyIds?: readonly string[];
}

/** One pass: up to `batchSize` requests, each claimed and closed in its own transaction. */
export const processRunRequests = async (deps: RunRequestDeps) => {
  const counts = { sent: 0, refused: 0, failed: 0 };
  const scope = deps.onlyIds ? `{${deps.onlyIds.join(',')}}` : null;
  for (let n = 0; n < (deps.batchSize ?? RUN_REQUEST_BATCH); n += 1) {
    const outcome = await deps.database.sql.begin(async (tx) => {
      const [request] = await tx<RunRequest[]>`
        SELECT id, job_name, kind, source_job_id, params, requested_by,
               floor(extract(epoch FROM created_at) * 1000)::float8 AS created_ms
          FROM job_run_requests
         WHERE status = 'pending'
           AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
         ORDER BY created_at, id
         LIMIT 1
         FOR UPDATE SKIP LOCKED`;
      if (!request) return null;
      // P-1404 (TRX-1179): the catalogue is read on this transaction's own connection. The queue
      // calls run on the queue login's connection (a role boundary: the worker login has no access
      // to pgboss); they are not atomic with this transaction, and need not be: a run is sent under
      // the request's id, so a repeat after a rollback inserts nothing, and a retry is recognised
      // as done (`retriedSince`).
      const result = await carryOut(request, catalogueOn(tx), deps.queue);
      await tx`
        UPDATE job_run_requests
           SET status = ${result.status}, handled_at = now(),
               sent_job_id = ${result.sentJobId}::uuid, detail = ${result.detail}
         WHERE id = ${request.id}`;
      const after = { status: result.status, sent_job_id: result.sentJobId, detail: result.detail };
      await tx`
        INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, before, after)
        VALUES ('system', ${RUN_REQUEST_ACTIONS[result.status]}, ${RUN_REQUEST_TARGET},
                ${request.id}, '{"status":"pending"}'::jsonb, ${JSON.stringify(after)}::jsonb)`;
      return result.status;
    });
    if (!outcome) break;
    counts[outcome] += 1;
  }
  return counts;
};

export interface PollLoop {
  /** Ends the loop and waits for a pass in progress. */
  stop(): Promise<void>;
}

/**
 * Runs `pass` now and then `intervalMs` after each pass ends. A pass that throws is logged by its
 * label and the loop goes on, so the poller cannot die silently (TRX-138 A).
 */
export const startPollLoop = (opts: {
  pass: () => Promise<unknown>;
  intervalMs: number;
  logger: Logger;
  name: string;
}): PollLoop => {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  const tick = () => {
    running = (async () => {
      try {
        await opts.pass();
      } catch (error) {
        opts.logger.error('poll pass failed', { poller: opts.name, error: errorLabel(error) });
      }
      if (!stopped) timer = setTimeout(tick, opts.intervalMs);
    })();
  };
  tick();
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
};

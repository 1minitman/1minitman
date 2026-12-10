-- 0020 · MOD-02-API-06 (GAP-MOD02-24, TRX-136): "Run now" and "Retry" on the Jobs page as
-- requests the worker carries out. The API never sends to the queue: it writes a row here, and
-- the worker (MOD-02-WRK-02) claims pending rows with FOR UPDATE SKIP LOCKED, calls its own
-- runNow() or retry, and records the outcome.
--
-- kind     run: a new run of job_name; retry: a retry of the failed pg-boss job source_job_id
-- status   pending → sent (sent_job_id names the pg-boss job), refused (worker_jobs no longer
--          allows it) or failed (the queue refused); handled_at is set with the outcome
-- At most one pending run per job and one pending retry per source job, so a second click
-- while one waits is refused instead of queuing a second run.
--
-- The read grant on pgboss.job is in packages/db/roles/roles.sql: the pgboss tables exist only
-- once a worker has started, so the grant is applied by `pnpm db:roles`, not here.
--
-- Run notes
--   * Additive only; safe on a live database.

CREATE TABLE job_run_requests (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  job_name      text NOT NULL REFERENCES worker_jobs (name),
  kind          text NOT NULL CHECK (kind IN ('run', 'retry')),
  source_job_id uuid,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'sent', 'refused', 'failed')),
  requested_by  uuid NOT NULL REFERENCES admin_users (id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  handled_at    timestamptz,
  sent_job_id   uuid,
  detail        text CHECK (char_length(detail) <= 500),
  CHECK ((kind = 'retry') = (source_job_id IS NOT NULL)),
  CHECK ((status = 'pending') = (handled_at IS NULL)),
  CHECK (sent_job_id IS NULL OR status = 'sent')
);

COMMENT ON TABLE job_run_requests IS 'Run-now and retry requests from the Jobs page (A31), carried out by the worker. The API writes pending rows; the worker claims them with FOR UPDATE SKIP LOCKED and sets the outcome. Migration 0020, GAP-MOD02-24, TRX-136.';

-- The worker's queue of pending requests, oldest first.
CREATE INDEX idx_job_run_requests_pending ON job_run_requests (created_at, id) WHERE status = 'pending';
-- One pending run per job, one pending retry per failed job.
CREATE UNIQUE INDEX uq_job_run_requests_open_run ON job_run_requests (job_name)
  WHERE status = 'pending' AND kind = 'run';
CREATE UNIQUE INDEX uq_job_run_requests_open_retry ON job_run_requests (source_job_id)
  WHERE status = 'pending' AND kind = 'retry';
-- A job's requests, newest first (the Jobs page).
CREATE INDEX idx_job_run_requests_job ON job_run_requests (job_name, created_at DESC);

-- 0358 · Each job's retries in the catalogue (P-1334; TRX-1108; GAP-MOD00-32; owner-approved
-- recommendation, 26 Nov 2026; coordinator, 30 Dec 2026).
--
-- The worker gave every queue pg-boss's retry defaults (2 retries, a first delay of 1 s, doubled
-- by `retryBackoff`), the same for all jobs. GAP-MOD00-32's approved recommendation: two catalogue
-- columns the runner reads when it creates or updates each job's queue. Their defaults are the
-- values the worker used, so nothing changes until a row is edited.
--
--   retry_limit          retries after the first attempt (pg-boss `retryLimit`), 0 to 20.
--   retry_delay_seconds  the first retry's delay (pg-boss `retryDelay`), 0 to 86400; backoff
--                        doubles it on each further retry, as before.
--
-- The runner applies a change at its next start (it already reads the catalogue there). Editing
-- them on the A31 Jobs page is not part of this change.
--
-- Run notes
--   * Two columns with defaults and CHECKs; existing rows take the defaults. Safe on a live
--     database and to run a second time.
--   * Down: ALTER TABLE worker_jobs DROP COLUMN retry_limit, DROP COLUMN retry_delay_seconds.

ALTER TABLE worker_jobs
  ADD COLUMN IF NOT EXISTS retry_limit smallint NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS retry_delay_seconds integer NOT NULL DEFAULT 1;

ALTER TABLE worker_jobs DROP CONSTRAINT IF EXISTS ck_worker_jobs_retry_limit;
ALTER TABLE worker_jobs ADD CONSTRAINT ck_worker_jobs_retry_limit
  CHECK (retry_limit BETWEEN 0 AND 20);
ALTER TABLE worker_jobs DROP CONSTRAINT IF EXISTS ck_worker_jobs_retry_delay;
ALTER TABLE worker_jobs ADD CONSTRAINT ck_worker_jobs_retry_delay
  CHECK (retry_delay_seconds BETWEEN 0 AND 86400);

COMMENT ON COLUMN worker_jobs.retry_limit IS
  'P-1334 (GAP-MOD00-32): retries after the first attempt (pg-boss retryLimit); default 2, as before.';
COMMENT ON COLUMN worker_jobs.retry_delay_seconds IS
  'P-1334 (GAP-MOD00-32): first retry delay in seconds (pg-boss retryDelay), doubled by backoff; default 1.';

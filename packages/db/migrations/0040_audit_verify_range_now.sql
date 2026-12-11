-- MOD-01-API-followup-verify-range-now (P-0310; TRX-181; MOD-01 plan v1.78; GAP-MOD01-39).
--
-- "Verify range now" ([ADM A07]): a super admin checks up to 7 days of the audit chain on
-- demand. `POST /audit/chain-runs` files a `job_run_requests` row with the range; the worker's
-- poller sends it to `audit.verify_chain`, which walks only that range and stores the run with
-- `run_by` and the range (the CHECK on `admin_audit_chain_runs` already holds a run with
-- `run_by` to 7 days).
--
-- 1. job_run_requests.params: the parameters of a run, validated per job by the API and again
--    by the worker. Null for every job but `audit.verify_chain`, which needs `{from, to}`; a
--    retry never carries any.
-- 2. The permission `audit.verify_chain`, granted to super_admin only (the baseline's
--    super_admin grant was a one-time cross join, so a later permission is granted here). Not
--    sensitive; no reason, approval or step-up: the check reads and changes nothing it checks.
-- 3. worker_jobs: `audit.verify_chain` may run on demand. Only `POST /audit/chain-runs` files it:
--    the Jobs page's run and retry refuse it (the API), and the worker refuses a request for it
--    without valid parameters.
--
-- Run notes
--   * Additive; safe on a live database. The new column is nullable with no default, so adding
--     it rewrites nothing.

ALTER TABLE job_run_requests
  ADD COLUMN params jsonb
    CHECK (params IS NULL OR jsonb_typeof(params) = 'object'),
  ADD CONSTRAINT job_run_requests_params_run_only CHECK (params IS NULL OR kind = 'run');

COMMENT ON COLUMN job_run_requests.params IS 'Parameters of a run, validated per job by the API and the worker; null for a job that takes none and for every retry. audit.verify_chain: {from, to}, at most 7 days. Migration 0040, TRX-181.';

INSERT INTO admin_permissions
  (key, domain, description, is_sensitive, requires_reason, requires_approval, requires_reauth)
VALUES
  ('audit.verify_chain', 'access', 'Check up to 7 days of the audit chain now', false, false,
   false, false);

INSERT INTO admin_role_permissions (role_id, permission_key)
SELECT id, 'audit.verify_chain' FROM admin_roles WHERE key = 'super_admin';

UPDATE worker_jobs SET run_now_allowed = true WHERE name = 'audit.verify_chain';

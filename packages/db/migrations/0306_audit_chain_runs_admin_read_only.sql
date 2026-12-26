-- 0306 · P-1042 (TRX-818; MOD-01; survey P-1040, coordinator ruling 12): the admin API reads the
-- audit chain's run log and never writes it. admin_audit_chain_runs is written only by the worker's
-- audit.verify_chain job (apps/worker/src/jobs/audit-verify-chain.ts, also for a run an admin starts,
-- which the worker executes); the admin API reads it (launch audit, incidents) and, when an
-- incident links a run (MOD-17 rule 14, `incident-store.ts`), stamps its `incident_id`. The blanket
-- `ON ALL TABLES` grant in roles.sql gave app_admin_api INSERT, UPDATE and DELETE on every column;
-- they are taken back here, UPDATE kept for `incident_id` alone, and the same follows the blanket
-- grant in roles.sql, so every later roles run keeps them off. A run is stamped once: the store
-- updates only `WHERE incident_id IS NULL`, which a grant cannot hold; network-incidents' rule 14
-- test proves another incident keeps off a linked run.
--
-- Run notes
--   * The role statement is guarded, as a migration may run before the roles exist (CI's clean
--     database). Safe to run a second time.
--   * Down: REVOKE UPDATE (incident_id) ON admin_audit_chain_runs FROM app_admin_api; then
--     GRANT INSERT, UPDATE, DELETE ON admin_audit_chain_runs TO app_admin_api.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    REVOKE INSERT, UPDATE, DELETE ON admin_audit_chain_runs FROM app_admin_api;
    GRANT UPDATE (incident_id) ON admin_audit_chain_runs TO app_admin_api;
  END IF;
END $$;

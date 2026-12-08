-- MOD-01-WRK-01 (TRX-119). The audit-chain verifier and the approval expiry.
--
-- 1. admin_audit_chain_runs.last_chain_seq: the highest chain_seq a run has checked, written after
--    each batch. A row of the audit log is verified when its chain_seq is at or below the
--    last_chain_seq of the latest finished nightly run (and below that run's first bad row, if it
--    found one). NULL until the run checks its first row. Nothing reads created_at for this.
-- 2. The two jobs' schedules, in UTC, written only where none is set (as 0007 did):
--    audit.verify_chain nightly at 02:30, clear of partitions.ensure (03:00 on the 1st);
--    approvals.expire every 15 minutes.

ALTER TABLE admin_audit_chain_runs
  ADD COLUMN last_chain_seq bigint CHECK (last_chain_seq >= 0);
COMMENT ON COLUMN admin_audit_chain_runs.last_chain_seq IS
  'TRX-119: highest chain_seq checked by this run, written after each batch; NULL before the first row.';

UPDATE worker_jobs SET cron = '30 2 * * *'  WHERE name = 'audit.verify_chain' AND cron IS NULL;
UPDATE worker_jobs SET cron = '*/15 * * * *' WHERE name = 'approvals.expire'  AND cron IS NULL;

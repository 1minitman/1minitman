-- MOD-01-WRK-01 (TRX-119). The audit-chain verifier and the approval expiry.
--
-- 1. admin_audit_chain_runs.last_chain_seq: the highest chain_seq a run has checked, written after
--    each batch. A row of the audit log is verified when its chain_seq is at or below the
--    last_chain_seq of the latest finished nightly run (and below that run's first bad row, if it
--    found one). NULL until the run checks its first row. Nothing reads created_at for this.
-- 2. Why a run is broken: break_cause chain_mismatch (a row fails its link or hash; it wins
--    when both are found) or null_chain_seq (rows with no chain_seq, counted in
--    null_chain_seq_rows: the chain trigger gives every row one, so such a row was written
--    around it). Set exactly when result is broken.
-- 3. The two jobs' schedules, in UTC, written only where none is set (as 0007 did):
--    audit.verify_chain nightly at 02:30, clear of partitions.ensure (03:00 on the 1st);
--    approvals.expire every 15 minutes.

ALTER TABLE admin_audit_chain_runs
  ADD COLUMN last_chain_seq bigint CHECK (last_chain_seq >= 0);
COMMENT ON COLUMN admin_audit_chain_runs.last_chain_seq IS
  'TRX-119: highest chain_seq checked by this run, written after each batch; NULL before the first row.';

ALTER TABLE admin_audit_chain_runs
  ADD COLUMN break_cause text CHECK (break_cause IN ('chain_mismatch', 'null_chain_seq')),
  ADD COLUMN null_chain_seq_rows bigint CHECK (null_chain_seq_rows >= 0);
-- Before this file a broken run could only be a mismatch.
UPDATE admin_audit_chain_runs SET break_cause = 'chain_mismatch' WHERE result = 'broken';
ALTER TABLE admin_audit_chain_runs
  ADD CONSTRAINT ck_audit_chain_runs_break_cause
    CHECK ((result = 'broken') = (break_cause IS NOT NULL));
COMMENT ON COLUMN admin_audit_chain_runs.break_cause IS
  'TRX-119: chain_mismatch (first_bad_chain_seq is set) or null_chain_seq; set exactly when result = broken.';
COMMENT ON COLUMN admin_audit_chain_runs.null_chain_seq_rows IS
  'TRX-119: rows of admin_audit_log with no chain_seq when the run started; NULL for runs before 0013.';

UPDATE worker_jobs SET cron = '30 2 * * *'  WHERE name = 'audit.verify_chain' AND cron IS NULL;
UPDATE worker_jobs SET cron = '*/15 * * * *' WHERE name = 'approvals.expire'  AND cron IS NULL;

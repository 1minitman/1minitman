-- MOD-01-WRK-followup-grant-expiry-audit (TRX-198, GAP-MOD01-62). The job that records a role
-- grant reaching its time limit in the audit log.
--
-- admin.grants.expire_audit runs every minute. For each grant past expires_at that is not revoked
-- and not the break-glass grant (admin.break_glass.expire closes that one), it writes one system
-- audit row grant.expire on the grant, once per end time, through the audit log's own insert path
-- (the chain trigger links it). The grant itself is not changed: v_admin_effective_permissions
-- already ignores it. Safe to run on demand: with nothing due it writes nothing.

INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
  ('admin.grants.expire_audit', 'every minute',
   'Record in the audit log each role grant that reaches its time limit', 'A03', true, false, true,
   'MOD-01-WRK-followup-grant-expiry-audit, TRX-198', '* * * * *')
ON CONFLICT (name) DO NOTHING;

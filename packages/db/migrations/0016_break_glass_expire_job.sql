-- MOD-01-API-09 (c) (TRX-123). Break-glass: the job that closes the account when its grant ends.
--
-- admin.break_glass.expire runs every minute. When the single is_break_glass account has a
-- break-glass grant past expires_at that is not yet revoked, it closes the account as
-- POST /admin/v1/break-glass/close does: the grant revoked, every session ended, the account
-- suspended (lock_reason 'break_glass_close', a password change due), a security incident opened
-- for review and every super admin notified. Until the job runs, v_admin_effective_permissions
-- already ignores the expired grant. Safe to run on demand: with nothing expired it does nothing.
-- The two notification types (breakglass.activated, breakglass.closed) need no seed:
-- admin_notifications.type is free text.

INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
  ('admin.break_glass.expire', 'every minute',
   'Close the break-glass account when its 4-hour grant ends', 'A03', true, false, true,
   'MOD-01-API-09 (c), TRX-123', '* * * * *')
ON CONFLICT (name) DO NOTHING;

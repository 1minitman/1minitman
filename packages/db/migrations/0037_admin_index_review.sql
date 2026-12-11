-- MOD-01-DB-followup-unused-index-review (P-0304; TRX-180, updating TRX-125; MOD-01 plan 1.74).
--
-- Reviewed against every query on the admin tables, with EXPLAIN at a year of sign-ins (P-0304).
--
-- 1. idx_admin_login_recent (email_hash, created_at DESC): no query reads the sign-in log by
--    e-mail hash. Lockout is kept in Redis (rl:/lock:admin.login), and the spray rule counts
--    distinct hashes over failed rows through idx_admin_login_failed_recent. 53 MB a year,
--    written on every sign-in step.
-- 2. idx_admin_login_country (admin_id, ip_country, created_at DESC) WHERE success: built for the
--    new-country alert, which reads admin_sessions instead (TRX-121: a password step that never
--    reached MFA is a success row but no sign-in). No other reader is specified; the admin detail's
--    Activity tab lists every step of one admin, which a success-only index cannot serve.
--    40 MB a year.
-- 3. idx_admin_sessions_factor: admin_sessions.mfa_factor_id references admin_mfa_factors ON DELETE
--    SET NULL with no index, so deleting an unconfirmed TOTP factor (startTotp) checked every
--    session row: 7.7 ms at 108,000 sessions, 0.3 ms with this index. Sessions are never purged.
--    Partial: the check looks up one factor id, and rows without a factor are never looked up.
--
-- The sign-in log is kept one year and sessions end within eight hours, so both tables are small
-- enough to build in the migration's transaction.

DROP INDEX idx_admin_login_recent;
DROP INDEX idx_admin_login_country;
CREATE INDEX idx_admin_sessions_factor ON admin_sessions (mfa_factor_id) WHERE mfa_factor_id IS NOT NULL;

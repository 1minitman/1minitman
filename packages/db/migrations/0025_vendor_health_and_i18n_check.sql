-- 0025 · MOD-02-WRK-01 (GAP-MOD02-33, GAP-MOD02-36, TRX-153): the settings and schedules of
-- `vendor.health` and of the `i18n.publish` integrity check.
--
-- 1. The OTP failover settings (GAP-MOD02-33), vendor-neutral so a vendor can be replaced in the
--    console without a release: the primary SMS vendor for one-time codes, its fallback, and how
--    many consecutive failed probes of the primary switch codes to the fallback (the same number
--    of consecutive good probes switch back). Values are vendor codes of `vendor_settings`.
-- 2. `vendor.health` runs every minute ([TR §11]); `i18n.publish` checks the newest publish of
--    each locale every 15 minutes (GAP-MOD02-36). The schedule text of both rows is kept;
--    the description of `i18n.publish` now says what the job does (GAP-MOD02-35).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse these rows (as for 0007).
--   * Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('vendor.otp_failover_threshold', '3', 'int', 'Consecutive failed probes of the primary SMS vendor that move one-time codes to the fallback; as many good probes move them back', false, 'GAP-MOD02-33', 1, 60, 'probes', 'otp'),
  ('vendor.otp_sms_primary', '"termii"', 'string', 'The vendor that sends one-time codes by SMS while its probes pass (a vendor_settings code)', false, 'GAP-MOD02-33', NULL, NULL, NULL, 'otp'),
  ('vendor.otp_sms_fallback', '"twilio"', 'string', 'The vendor that sends one-time codes by SMS while the primary is failing (a vendor_settings code)', false, 'GAP-MOD02-33', NULL, NULL, NULL, 'otp')
ON CONFLICT (key) DO NOTHING;

UPDATE worker_jobs SET cron = '* * * * *'    WHERE name = 'vendor.health' AND cron IS NULL;
UPDATE worker_jobs SET cron = '*/15 * * * *' WHERE name = 'i18n.publish'  AND cron IS NULL;
UPDATE worker_jobs
   SET description = 'Check that the newest published snapshot of each locale is present and matches its recorded SHA-256'
 WHERE name = 'i18n.publish';

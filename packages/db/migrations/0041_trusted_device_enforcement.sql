-- 0041 · Trusted-device enforcement (MOD-01-API-followup-trusted-device-enforcement, P-0330;
-- GAP-MOD01-34, decided by the owner 11 Dec 2026). Phase: expand; nothing is dropped except one
-- CHECK that is replaced by a wider one.
--
-- 1. `admin.trusted_device_enforcement`: whether holders of a role in
--    `admin.trusted_device_required_roles` must sign in with the passkey of an approved device.
--    False in every environment until it is set: staging turns it on to test, and the go-live
--    checklist (MOD-19) turns it on in production. The role list keeps AD-03's seed (0009).
--    While it is true, a listed holder whose session's factor is not an approved device of theirs
--    reaches only device registration, `GET /me`, keep-alive and sign-out (403 `device_required`
--    otherwise). The break-glass account is exempt.
-- 2. admin_security_alerts.rule gains `new_trusted_device`: raised when a device is approved, on
--    the bell of the admin and of every holder of `admins.manage`, and by N38 to the admin.
--
-- Run notes
--   * Safe on a live database. The insert keeps a value already set (ON CONFLICT DO NOTHING).
--   * The CHECK is replaced inside the migration's transaction; every existing row passes the
--     wider check, which PostgreSQL validates as it is added.
--   * Down: delete the key; restore the CHECK without `new_trusted_device` after deleting any
--     alert rows of that rule.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('admin.trusted_device_enforcement', 'false', 'bool', 'Holders of the trusted-device roles must sign in from an approved device', false, 'AD-03', NULL, NULL, NULL, 'admin')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE admin_security_alerts DROP CONSTRAINT admin_security_alerts_rule_check;
ALTER TABLE admin_security_alerts ADD CONSTRAINT admin_security_alerts_rule_check CHECK (rule IN
  ('new_network','new_country','impossible_travel','repeated_failures','spray','offhours_super_admin','passkey_anomaly','new_trusted_device'));

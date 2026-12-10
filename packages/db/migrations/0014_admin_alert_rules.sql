-- MOD-01-API-09 (a) (TRX-121). Admin sign-in alerts ([ADM A03] "Login anomaly alerts", rule 22).
--
-- 1. The thresholds the rules use, so none is a literal in code (rule 3, TRX-052). The values are
--    the ones [ADM A03] states: 5 failed password or code attempts for one admin within
--    15 minutes; failed attempts for 3 different e-mails from one network within 15 minutes; a
--    network is the /24 of an IPv4 address or the /48 of an IPv6 one; travel faster than
--    900 km/h between two sign-ins (that rule waits for coordinates, GAP-MOD01-32, and nothing
--    reads the key yet).
-- 2. idx_admin_alerts_created: everyone's alerts newest first, in keyset pages
--    (GET /security-alerts for a holder of admins.manage).
-- 3. idx_admin_login_failed_recent: the failed steps of the last minutes, which both failure
--    rules count after every failure (one admin's for repeated failures, one network's for
--    spray). Failures by time, so either count reads only its window; an index led by admin_id
--    let the spray count read every failure ever kept.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('admin.alerts.repeated_failures', '{"count":5,"window_minutes":15}', 'json', 'Failed sign-in steps for one admin that raise an alert', false, 'ADMIN A03', NULL, NULL, NULL, 'admin'),
  ('admin.alerts.spray',             '{"emails":3,"window_minutes":15}', 'json', 'Different e-mails failing from one network that raise an alert', false, 'ADMIN A03', NULL, NULL, NULL, 'admin'),
  ('admin.alerts.prefix',            '{"v4":24,"v6":48}', 'json', 'Prefix lengths that make one network for the alerts', false, 'ADMIN A03', NULL, NULL, NULL, 'admin'),
  ('admin.alerts.travel_kmh',        '900', 'int', 'Speed between two sign-ins that raises an impossible-travel alert', false, 'ADMIN A03', 100, 2000, 'km/h', 'admin')
ON CONFLICT (key) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_admin_alerts_created ON admin_security_alerts (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_admin_login_failed_recent ON admin_login_attempts (created_at DESC)
  WHERE success = false;

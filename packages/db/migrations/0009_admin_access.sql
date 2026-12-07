-- 0009 · Admin access and governance (MOD-01-DB-01). Phase: expand; nothing is dropped except one
-- CHECK that is replaced by a wider one.
--
-- 1. GAP-MOD01-02 (TRX-052): the console rules a person meets become remote_config keys, so they
--    are edited in A24 and never hard-coded. Values are the ones fixed in [ADM A02], [ADM A03],
--    [ADM A05], [ADM A06], [ADM A07], [ADM §1.4] and AD-01, AD-03, AD-04. The first three carry a
--    max_value so they can be tightened but never loosened past the decided value. Limits that a
--    CHECK enforces (session length 8 h, break-glass grant 4 h, reason length) stay fixed.
--    These keys are changed under `config.remote` like every other key.
-- 2. GAP-MOD01-03 (TRX-102): admin_users.password_change_required. Set by an MFA reset, a
--    break-glass close and "This wasn't me"; cleared by POST /admin/v1/me/password.
-- 3. GAP-MOD01-07 (TRX-109, DEC-008): staff e-mail goes through the notification outbox.
--    notifications.recipient_kind gains 'admin' (the non-member rule of ck_notifications_recipient
--    already requires an encrypted address, its hash and the e-mail channel), and two staff
--    templates are seeded: N37 the invite link, N38 a security alert. Their copy keys follow the
--    n<code>.title / n<code>.body pattern of N01 to N36; the text is seeded with the catalogue.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('admin.session_idle_minutes',            '30',  'int',  'Admin idle sign-out',                                   false, 'ADMIN A03',  5,  30,  'minutes', 'admin'),
  ('admin.session_idle_warning_minutes',    '5',   'int',  'Warning before idle sign-out',                          false, 'ADMIN A03',  1,  5,   'minutes', 'admin'),
  ('admin.reauth_window_minutes',           '5',   'int',  'Fresh-MFA window for re-auth permissions',              false, 'ADMIN A03',  1,  5,   'minutes', 'admin'),
  ('admin.approval_expiry_hours',           '72',  'int',  'Approval request validity',                             false, 'ADMIN A06',  1,  168, 'hours',   'admin'),
  ('admin.allowed_email_domains',           '["1minit.com"]', 'json', 'Staff e-mail domains for invites',            false, 'AD-01',      NULL, NULL, NULL,    'admin'),
  ('admin.security_alert_lock_hours',       '24',  'int',  'Lock after "This wasn''t me"',                          false, 'ADMIN A03',  1,  168, 'hours',   'admin'),
  ('admin.super_admin_second_grant_max_days','90', 'int',  'Longest grant of super_admin to a second person',       false, 'ADMIN A05',  1,  365, 'days',    'admin'),
  ('admin.trusted_device_required_roles',   '["super_admin","finance","trust_safety_lead","privacy_officer"]', 'json', 'Roles that need a trusted device in production', false, 'AD-03', NULL, NULL, NULL, 'admin'),
  ('admin.alerts.lookback_days',            '90',  'int',  'New network / country look-back',                       false, 'ADMIN A03',  7,  365, 'days',    'admin'),
  ('admin.alerts.offhours',                 '{"start":"00:00","end":"05:00","tz":"Africa/Lagos"}', 'json', 'Off-hours super-admin alert window', false, 'AD-04', NULL, NULL, NULL, 'admin'),
  ('admin.audit_query_max_days',            '31',  'int',  'Longest audit search range',                            false, 'ADMIN A07',  1,  366, 'days',    'admin'),
  ('admin.export_link_valid_hours',         '24',  'int',  'Console export link validity',                          false, 'ADMIN §1.4', 1,  24,  'hours',   'admin'),
  ('admin.recovery_codes_low_water',        '2',   'int',  'Prompt to regenerate recovery codes',                   false, 'ADMIN A02',  0,  9,   'codes',   'admin')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE admin_users ADD COLUMN password_change_required boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN admin_users.password_change_required IS 'A password change is due: set by an MFA reset, a break-glass close and "This wasn''t me"; cleared by POST /admin/v1/me/password. While true the session may only change the password (GAP-MOD01-03, TRX-102). Migration 0009.';

ALTER TABLE notifications DROP CONSTRAINT notifications_recipient_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_recipient_kind_check CHECK (recipient_kind IN
  ('member','waitlist','newsletter','contact','applicant','story_partner','investor_contact','admin'));

INSERT INTO notification_templates (code, category_key, channels, trigger_desc, title_key, body_key, deep_link, email_template, throttle_rule, bypass_quiet_hours, required_channels) VALUES
  ('N37', 'security', '{email}', 'Staff: invitation to the console (A08), link valid admin.invite_valid_hours', 'n37.title', 'n37.body', '/invite/:token', 'admin_invite', 'per invite', true, '{email}'),
  ('N38', 'security', '{email}', 'Staff: security alert on the account (A03)', 'n38.title', 'n38.body', '/account/security', 'admin_security_alert', 'per alert', true, '{email}')
ON CONFLICT (code) DO NOTHING;

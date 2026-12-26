-- 0307 · P-1049 (TRX-825): paid sends and the reset start are capped per account, per address,
-- per country and in total; SMS goes only to allowed countries.
--
-- The P-1035/P-1047 abuse survey found the Black Badge phone step (`POST
-- /v1/verification/phone/start`) capped per destination number only, and the password reset start
-- not capped at all outside the per-address OTP limit. From here (coordinator, 25 Dec 2026; values
-- admin-managed, tunable in A35):
--   * two new policy scopes: `country` (the destination's country, ISO 3166-1 alpha-2) and
--     `global` (one counter for the whole service);
--   * verify_phone.account and verify_phone.ip on the phone step's start, sms.country and
--     sms.global before any SMS, WhatsApp or voice code is sent; otp.send (per number) stays;
--   * reset.start.ip and reset.start.global on the password reset start;
--   * `sms.allowed_countries`: the countries a code may be sent to, seeded from the launch markets
--     (`countries.is_launch_market`, Nigeria today). A change of market is the owner's. An empty
--     list refuses every country (fails closed).
--
--   * Data and a constraint only; safe on a live database and to run a second time.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the six policies and the key; restore the scope check without the two scopes.

ALTER TABLE rate_limit_policies DROP CONSTRAINT IF EXISTS rate_limit_policies_scope_check;
ALTER TABLE rate_limit_policies ADD CONSTRAINT rate_limit_policies_scope_check
  CHECK (scope IN ('ip','device','account','phone','email','account_ip','country','global'));

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('verify_phone.account', 'account', 3, 86400, NULL, 'POST /v1/verification/phone/start',
   'Black Badge phone codes a member may ask for a day (TRX-825)'),
  ('verify_phone.ip', 'ip', 10, 3600, NULL, 'POST /v1/verification/phone/start',
   'Black Badge phone codes asked for from one address an hour (IPv6 counted per /64 once TRX-826 lands)'),
  ('sms.country', 'country', 200, 86400, NULL, 'POST /v1/verification/phone/start',
   'Black Badge phone codes sent to numbers of one country a day (TRX-825; phone sign-in and trusted-contact messages join it in P-1051)'),
  ('sms.global', 'global', 1000, 86400, NULL, 'POST /v1/verification/phone/start',
   'Black Badge phone codes sent by SMS, WhatsApp or voice a day, in total (TRX-825; phone sign-in and trusted-contact messages join it in P-1051). A shared ceiling: reaching it stops these sends for everyone until the window passes'),
  ('reset.start.ip', 'ip', 10, 3600, NULL, 'POST /v1/auth/password/reset/start',
   'Password reset starts from one address an hour (TRX-825)'),
  ('reset.start.global', 'global', 500, 3600, NULL, 'POST /v1/auth/password/reset/start',
   'Password reset starts an hour, in total (TRX-825). A shared ceiling: reaching it stops resets for everyone until the window passes')
ON CONFLICT (key) DO NOTHING;

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key)
SELECT 'sms.allowed_countries',
       coalesce((SELECT jsonb_agg(iso2::text ORDER BY iso2) FROM countries WHERE is_launch_market),
                '[]'::jsonb),
       'json',
       'Countries (ISO 3166-1 alpha-2) a verification code may be sent to by SMS, WhatsApp or voice. Seeded from the launch markets; a change of market is the owner''s. Empty refuses every country',
       false, 'TRX-825; P-1049', 'platform'
ON CONFLICT (key) DO NOTHING;

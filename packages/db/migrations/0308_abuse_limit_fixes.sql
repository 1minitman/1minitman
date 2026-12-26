-- 0308 · P-1050 (TRX-826): rate limits that are enforced, that no stranger can turn on a member,
-- and that hold on paid sends when Redis is down.
--
-- From the P-1047 abuse-controls survey (coordinator's rulings, 25 Dec 2026):
--   * Three policies the API counts had no row, so they were never enforced (a missing row is
--     logged and skipped): `events.user`, `support.messages`, `feedback.send`. Seeded here.
--   * The sign-in pause is per account *and address* (`login.account_ip`: 5 wrong passwords, then
--     15 minutes for that address only). The account-wide count (`login.account`) is raised to 30
--     and locks nothing; past it a wrong password is answered after `login.wrong_password_delay_ms`.
--   * `fail_closed`: a policy that caps a paid send (SMS, e-mail) refuses when Redis cannot
--     answer, where every other policy keeps failing open (DEC-002 stays for the lockouts).
--
--   * Data, one column and one key; safe on a live database and to run a second time.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: drop the column; delete the four policies and the key; restore login.account to
--     5 per 900 s with a 900 s lockout.

ALTER TABLE rate_limit_policies
  ADD COLUMN IF NOT EXISTS fail_closed boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN rate_limit_policies.fail_closed IS
  'P-1050 (TRX-826): refuse (503) when the limiter cannot answer, as the lockout policies do; set on the caps of paid sends. Others fail open (DEC-002).';

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('events.user', 'account', 600, 60, NULL, 'POST /v1/events',
   'Analytics event batches a member may send a minute (TRX-826; counted since P-0702, seeded now)'),
  ('support.messages', 'account', 30, 60, NULL, 'POST /v1/support/tickets, POST /v1/support/tickets/{id}/messages',
   'Support messages a member may send a minute (TRX-826)'),
  ('feedback.send', 'account', 10, 3600, NULL, 'POST /v1/feedback',
   'Feedback a member may send an hour (TRX-826)'),
  ('login.account_ip', 'account', 5, 900, 900, 'POST /v1/auth/password/login, POST /v1/auth/oauth/link, re-auth',
   'Wrong passwords for one account from one address before a 15-minute pause for that address (TRX-826)')
ON CONFLICT (key) DO NOTHING;

UPDATE rate_limit_policies
   SET max_requests = 30, lockout_seconds = NULL,
       description = 'Wrong passwords for one account from every address before each further one is slowed (login.wrong_password_delay_ms); never a lock (TRX-826)'
 WHERE key = 'login.account' AND max_requests = 5 AND lockout_seconds = 900;

UPDATE rate_limit_policies SET fail_closed = true
 WHERE key IN ('otp.send', 'otp.send.email', 'verify_phone.account', 'verify_phone.ip',
               'sms.country', 'sms.global', 'reset.start.ip', 'reset.start.global', 'signup.ip');

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('login.wrong_password_delay_ms', '2000', 'int',
   'Milliseconds a wrong password is held before its answer once the account-wide count (login.account) is passed; slows a spread-out guessing run, never locks the owner out. 0 for none',
   false, 'TRX-826; P-1050', 0, 30000, 'ms', 'platform')
ON CONFLICT (key) DO NOTHING;

-- MOD-03-API-01 (GAP-MOD03-15, coordinator 9 Dec 2026). Sends of a one-time code to an e-mail
-- address are counted like sends to a number: at most 5 an hour (MOD-03 rule 6, [TR §13.2]). The
-- baseline policy `otp.send` is phone-scoped, so nothing counted e-mail sends. The numbers are those
-- of `otp.send`; the 60 s between sends is the separate `otp.resend_seconds` cool-down.
-- 0019 is not used: this file lands after 0020 (#159).

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('otp.send.email', 'email', 5, 3600, NULL,
   'POST /v1/auth/email/start, /v1/auth/password/reset/start and every other e-mail code send',
   '5 e-mail code sends an hour per address; 60 s between sends enforced separately')
ON CONFLICT (key) DO NOTHING;

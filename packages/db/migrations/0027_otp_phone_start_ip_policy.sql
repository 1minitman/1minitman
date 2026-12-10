-- MOD-03-API-07 (GAP-MOD03-37, coordinator 10 Dec 2026). Phone sign-in start answers 202 for every
-- number, so a per-address limit stops one client walking the number space. 20 starts an hour per
-- IP, no lockout: many members share an address behind carrier NAT; the per-number `otp.send`
-- limit and the integrity check do the heavier limiting.
-- Lands after 0022 to 0026 (open pull requests).

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('otp.phone_start.ip', 'ip', 20, 3600, NULL,
   'POST /v1/auth/phone/start',
   '20 phone sign-in starts an hour per IP address')
ON CONFLICT (key) DO NOTHING;

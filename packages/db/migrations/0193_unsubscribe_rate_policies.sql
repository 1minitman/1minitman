-- 0193 · MOD-11-API-followup-one-click-rate-policy (P-0610; TRX-395): the rate policies of the
-- member e-mail unsubscribe (P-0560, TRX-386), as ruled by api-coordinator on 17 Dec 2026
-- (GAP-MOD11-82). Phase: expand; data only.
--
-- RFC 8058 one-click posts come from the mail provider's servers, so many members share a few
-- addresses and the website forms' `public.forms` (10 an hour per address) would refuse real
-- unsubscribes. Both unsubscribe routes count under these two instead:
-- 1. `public.unsubscribe.token`: 10 a minute per link. The `account` scope is used for the
--    unsubscribe token (a link stands for one member and category): the route supplies the
--    token's SHA-256 as the identity, which the limiter hashes again, so no token sits in a key;
--    every key carries the policy name, so it never meets a real account's counter. Unknown
--    tokens are counted the same way, so a hammered link answers alike whether it exists or not.
-- 2. `public.unsubscribe.ip`: 600 an hour per hashed caller address, a loose backstop that a
--    mail provider's shared addresses stay under.
-- Coordinator values (GAP-MOD11-82); the console edits them like every policy, without a restart.
--
-- Run notes
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited.

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('public.unsubscribe.token', 'account', 10, 60, NULL,
   'POST /public/v1/email/unsubscribe, POST /public/v1/email/unsubscribe/status',
   'Member e-mail unsubscribe: 10 a minute per link; account scope used for the unsubscribe token (a link stands for one member and category)'),
  ('public.unsubscribe.ip', 'ip', 600, 3600, NULL,
   'POST /public/v1/email/unsubscribe, POST /public/v1/email/unsubscribe/status',
   'Member e-mail unsubscribe: 600 an hour per caller address, a backstop that mail providers stay under')
ON CONFLICT (key) DO NOTHING;

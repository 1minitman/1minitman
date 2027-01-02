-- 0381 · P-1446 (TRX-1221; coordinator, 1 Jan 2027): a per-member cap on B2's code checks.
-- Phase: expand; one rate_limit_policies row, nothing else.
--
-- POST /v1/verification/phone/confirm (B2) checks the code sent by B1's start. The code's own
-- tries are counted per code (otp.verify.sms, P-1050), and since P-1446 each check claims its try
-- before the code is checked. The start is capped per member (verify_phone.account) and per
-- address (verify_phone.ip); the confirm now has its per-member cap too:
--
--   verify_phone.confirm.account   account   10 in 3600 s, no lockout, fail_closed
--     POST /v1/verification/phone/confirm
--
-- No lockout: a code's wrong tries already lock that code (otp.verify.sms). fail_closed (0308,
-- P-1050): it guards the check of a paid send, as the caps of paid sends do, so a Redis that
-- cannot answer refuses the check rather than letting it through uncounted.
--
--   * Down: DELETE FROM rate_limit_policies WHERE key = 'verify_phone.confirm.account'.

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, fail_closed, applies_to, description) VALUES
  ('verify_phone.confirm.account', 'account', 10, 3600, NULL, true,
   'POST /v1/verification/phone/confirm',
   'Phone code checks a member may make an hour (P-1446, TRX-1221)')
ON CONFLICT (key) DO NOTHING;

-- 0379 · P-1423 (TRX-1198; GAP-MOD11-02; coordinator, 1 Jan 2027): a limit on an admin's test sends.
-- Phase: expand; one rate_limit_policies row, nothing else.
--
-- A25's test send reaches the calling admin's own address, and since P-1423 their own push token and
-- verified SMS number too. GAP-MOD11-21 (10 Dec 2026, TRX-164) set no limit in v1, the permission,
-- the reason, the idempotency key and the audit bounding it; with SMS, which costs a paid send from
-- our sender ID and whose number is set by a code sent to it, the coordinator rules a limit per
-- admin (1 Jan 2027), superseding that decision:
--
--   admin.test_send   account   10 in 3600 s, no lockout, fail_closed
--     POST /admin/v1/templates/{code}/test-send (e-mail, push, SMS) and
--     PUT /admin/v1/me/test-destinations/sms (the code sent to the new number) and
--     POST /admin/v1/me/test-destinations/sms/verify (each check of that code).
--
-- A code sent and its five tries take six of the hour's ten.
--
-- fail_closed (0308, P-1050): it caps paid sends (SMS), as the other caps of paid sends do, so a
-- Redis that cannot answer refuses a test send rather than letting it through uncounted.
--
-- The SMS that carries an admin's test-number code is worded by one i18n string, published in `en`
-- (pcm and fr fall back to it, rule 14) and edited in A24 like any other: a PLACEHOLDER under
-- GAP-MOD02-10 (staff copy is the owner's; coordinator, 1 Jan 2027), `{code}` its only variable.
--
--   * Down: DELETE FROM rate_limit_policies WHERE key = 'admin.test_send';
--     DELETE FROM i18n_strings WHERE key = 'notifications.admin_test_code.body'.

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, fail_closed, applies_to, description) VALUES
  ('admin.test_send', 'account', 10, 3600, NULL, true,
   'POST /admin/v1/templates/{code}/test-send, PUT /admin/v1/me/test-destinations/sms, POST /admin/v1/me/test-destinations/sms/verify',
   'Test sends an admin may make an hour, every channel together, with the codes sent to a new SMS test number and their checks (P-1423, TRX-1198)')
ON CONFLICT (key) DO NOTHING;

INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('notifications.admin_test_code.body', 'en',
   '[TEST] Your 1minitman test code is {code}. It expires in 10 minutes. If you did not ask for it, tell your security lead.',
   'published', true,
   'The SMS that carries the one-time code confirming an admin''s own SMS test number (A25 test sends; P-1423, TRX-1198); {code} is the six-digit code. PLACEHOLDER (GAP-MOD02-10): not the owner''s text.')
ON CONFLICT (key, locale) DO NOTHING;

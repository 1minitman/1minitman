-- 0023 · The one-time code e-mail (MOD-11-DB-01a). Phase: expand; nothing is dropped except one
-- CHECK that is replaced by a wider one.
--
-- 1. GAP-MOD03-24, GAP-MOD03-07 (TRX-059, TRX-146): template N39 "Your code", the next free code
--    after the staff templates N37 and N38 of 0009. One template serves every code sent by e-mail:
--    password reset (MOD-03-API-05), e-mail sign-up (MOD-03-API-03a) and a new-device code by
--    e-mail. Category `security`, e-mail only, required and past quiet hours: a code is never
--    held back or switched off. The e-mail has no button, since the code is typed on the screen
--    that asked for it (E2, R2, L3), so `deep_link` is 'none'. SMS and WhatsApp channels come
--    with the phone sign-in task. The code itself never rests in clear in the outbox: it travels
--    sealed in `params.code_enc` (GAP-MOD11-13).
-- 2. GAP-MOD11-12 (TRX-146): notifications.recipient_kind gains 'signup', for a code sent to an
--    address that has no account yet. Like 'admin' it is e-mail only, and the existing
--    ck_notifications_recipient already requires the sealed address and its hash.
-- 3. The `en` copy of n39.title and n39.body, published, so the delivery job can render N39
--    before the bundle import (MOD-02-API-08) runs (TRX-036). The wording is provisional, on
--    GAP-MOD02-15's owner list (P-0163). ON CONFLICT DO NOTHING keeps any value an editor has set.

ALTER TABLE notifications DROP CONSTRAINT notifications_recipient_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_recipient_kind_check CHECK (recipient_kind IN
  ('member','waitlist','newsletter','contact','applicant','story_partner','investor_contact','admin','signup'));
ALTER TABLE notifications ADD CONSTRAINT ck_notifications_signup_email CHECK (recipient_kind <> 'signup' OR channel = 'email');

INSERT INTO notification_templates (code, category_key, channels, trigger_desc, title_key, body_key, deep_link, email_template, throttle_rule, bypass_quiet_hours, required_channels) VALUES
  ('N39', 'security', '{email}', 'One-time code by e-mail: password reset, e-mail sign-up, new-device sign-in. No button: the code is typed on the screen that asked for it (E2, R2, L3)', 'n39.title', 'n39.body', 'none', 'one_time_code', 'per code request (resend wait otp.resend_seconds)', true, '{email}')
ON CONFLICT (code) DO NOTHING;

INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('n39.title', 'en', 'Your 1minitman code', 'published', false, 'N39 e-mail subject. Never holds the code (lock-screen previews). Provisional (GAP-MOD02-15).'),
  ('n39.body', 'en', 'Your code is {code}. It expires in {minutes} minutes. If you didn’t ask for it, you can ignore this email.', 'published', true, 'N39 e-mail body: {code} the six digits, {minutes} otp.ttl_minutes. Provisional (GAP-MOD02-15).')
ON CONFLICT (key, locale) DO NOTHING;

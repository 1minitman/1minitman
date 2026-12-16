-- 0157 · MOD-11-API-07 (P-0559; TRX-344): the website newsletter's confirmation link and consent
-- text, as ruled by api-coordinator on 15 Dec 2026. Phase: expand; data only.
--
-- 1. W03's `deep_link` carries the token (GAP-MOD11-76). Seeded as `/newsletter/confirm` with no
--    placeholder, so the e-mail's {link} had no token; the website reads it from the query string
--    (`/newsletter/confirm?token=…`), and the worker's buildLink fills `:token` from the sealed
--    `token_enc` param.
-- 2. `newsletter.consent` (i18n, en): the consent text the sign-up form shows; the API hashes the
--    text itself into `consent_text_hash` and never takes it from the request. The wording is a
--    PLACEHOLDER, an owner copy item (GAP-MOD11-78), seeded as `draft`: in production the sign-up
--    answers 503 until the owner's text is published, because placeholder wording is no valid
--    consent.
--
-- Run notes
--   * Safe to run a second time: the update sets the same value, the insert keeps an edited text.

UPDATE notification_templates SET deep_link = '/newsletter/confirm?token=:token'
 WHERE code = 'W03' AND deep_link = '/newsletter/confirm';

INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('newsletter.consent', 'en',
   'PLACEHOLDER: the newsletter consent wording, to be supplied by the owner.',
   'draft', false,
   'W36 newsletter consent text, hashed into newsletter_subscribers.consent_text_hash (GAP-MOD11-78)')
ON CONFLICT (key, locale) DO NOTHING;

-- 0219 · MOD-16-API-06, consent receipts (P-0706; TRX-484; MOD-16 plan rule 24), as ruled by
-- api-coordinator on 21 Dec 2026. Phase: expand; data only.
--
-- The website's cookie banner records each choice as a consent receipt (W03,
-- `POST /public/v1/consent-receipts`). A lost consent record is worse than a queued form, so the
-- receipts keep working while the website is in maintenance, as the safety report does
-- (coordinator, Q6): `consent_receipts` joins `site_settings.maintenance.exempt_forms` (OD-32).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the site_settings four-eyes
--     trigger), as for 0007, 0062, 0163 and 0204.
--   * Safe to run a second time: a key already in the list is not added again, and nothing else
--     in the setting changes.

UPDATE site_settings
   SET value = jsonb_set(value, '{exempt_forms}',
                         coalesce(value -> 'exempt_forms', '[]'::jsonb) || '["consent_receipts"]'::jsonb)
 WHERE key = 'maintenance'
   AND NOT coalesce(value -> 'exempt_forms', '[]'::jsonb) ? 'consent_receipts';

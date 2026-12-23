-- 0258 · MOD-10: the billing web app's base URL as a public config key (P-0901; TRX-676), as
-- ruled by api-coordinator on 23 Dec 2026. Phase: expand; data only.
--
-- The member app's billing screens link "on the web" to the billing web app (apps/web, BL1–BL3,
-- B9, P5/GD5 Web). Its address differs per environment and is set at deploy, so it is admin-managed
-- config, not a constant: `GET /v1/config` serves it with the other public keys.
--
-- 1. `billing.web_app_url` (string, public, billing group): the billing web app's base URL
--    (https). Seeded null: while it is null the app hides its "on the web" links. The owner sets it
--    at deploy (coordinator's deploy list). An admin edits it through the config console; the
--    https check on every `*_url` key's write is P-0902 (TRX-677).
--
-- Run notes
--   * Data only; safe on a live database. Safe to run again (ON CONFLICT DO NOTHING).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007, 0062, 0163, 0204, 0214 and 0251.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts

-- 1.
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('billing.web_app_url', 'null', 'string',
   'The billing web app''s base URL (https); null hides the app''s "on the web" billing links. Set at deploy',
   true, 'TRX-676', 'billing')
ON CONFLICT (key) DO NOTHING;

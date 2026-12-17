-- 0153 · MOD-14-API-05 (P-0554; TRX-339): the two timings of the public form pipeline (MOD-14 plan
-- rule 13), as ruled by api-coordinator on 15 Dec 2026 (GAP-MOD14-28). Phase: expand; data only.
--
-- 1. `forms.min_submit_seconds` (remote_config, group forms): the least time between the form
--    token being issued and the form being sent. Sooner answers `cooldown`, so a person who fills
--    the form by autofill is told to wait rather than dropped. 3 seconds.
-- 2. `forms.token_ttl_seconds` (remote_config, group forms): how long a form token from
--    `GET /public/v1/forms/{form_key}/token` is accepted. 3600 seconds (an hour).
-- Both are coordinator-decided defaults, tunable in the admin console; neither is public (the API
-- applies them, the website never reads them).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007 and 0062.
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('forms.min_submit_seconds', '3', 'int',
   'Least time between a website form token being issued and the form being sent; sooner answers cooldown',
   false, 'TRX-339', 0, 60, 'seconds', 'forms'),
  ('forms.token_ttl_seconds', '3600', 'int',
   'How long a website form token is accepted after it is issued', false, 'TRX-339', 300, 86400,
   'seconds', 'forms')
ON CONFLICT (key) DO NOTHING;

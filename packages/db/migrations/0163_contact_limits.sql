-- 0163 · MOD-14-API-07 (P-0565; TRX-350): the limits of `POST /public/v1/contact` and
-- `POST /public/v1/safety-reports` (MOD-14 plan rule 20, §4.1 lines 218–219), as ruled by
-- api-coordinator on 15 Dec 2026. Phase: expand; data only. Coordinator-decided values, tunable in
-- the admin console; none is public.
--
-- 1. `contact.retention_months`: how long a submission is kept; `retention_until` is set to now
--    plus this many months at submit (24 months, DN-24), and the `contact.retention` job deletes
--    rows past it.
-- 2. `contact.max_attachments`: the most uploads a contact form attaches; 3 (W33, rule 20).
-- 3. `contact.safety_max_attachments`: the most uploads a safety report attaches; 5 (W34,
--    rule 20).
-- The bounds keep an edit inside the rule's caps.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007 and 0062.
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('contact.retention_months', '24', 'int',
   'Months a website contact submission or safety report is kept (retention_until)',
   false, 'TRX-350; STD-12; DB-06', 1, 120, 'months', 'forms'),
  ('contact.max_attachments', '3', 'int',
   'Most uploads a website contact form attaches (upload_ids); more is refused (422)',
   false, 'TRX-350', 0, 3, 'files', 'forms'),
  ('contact.safety_max_attachments', '5', 'int',
   'Most uploads a website safety report attaches (upload_ids); more is refused (422)',
   false, 'TRX-350', 0, 5, 'files', 'forms')
ON CONFLICT (key) DO NOTHING;

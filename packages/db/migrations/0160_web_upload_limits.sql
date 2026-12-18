-- 0160 · MOD-14-API-06 (P-0562; TRX-347): the limits of `POST /public/v1/uploads` (MOD-14 plan
-- rule 20, §4.1 line 220), as ruled by api-coordinator on 15 Dec 2026 (GAP-MOD14-29). Phase:
-- expand; data only. Coordinator-decided values, tunable in the admin console; none is public.
--
-- 1. `web_uploads.max_bytes`: the largest declared upload; 5 MiB, the `web_uploads.bytes` ceiling
--    (the bound keeps an edit inside it); larger is refused (413).
-- 2. `web_uploads.url_ttl_seconds`: the life of the presigned PUT; 600 s, as member media's.
-- 3. `web_uploads.mime_types.contact_attachment`: images only (the contact form takes "≤ 3
--    images", W33).
-- 4. `web_uploads.mime_types.safety_evidence`: images and PDF; a PDF is refused in production until
--    the PDF sanitiser exists (GAP-MOD04-43, GAP-MOD14-30). No DOCX for either.
-- Every type must also be one `web_uploads.mime_type`'s CHECK allows.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007 and 0062.
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('web_uploads.max_bytes', '5242880', 'int',
   'Largest declared website upload (POST /public/v1/uploads); larger is refused (413)',
   false, 'TRX-347', 1, 5242880, 'bytes', 'forms'),
  ('web_uploads.url_ttl_seconds', '600', 'int',
   'Life of the presigned upload URL POST /public/v1/uploads answers',
   false, 'TRX-347', 60, 3600, 'seconds', 'forms'),
  ('web_uploads.mime_types.contact_attachment', '["image/jpeg","image/png","image/webp","image/heic"]', 'json',
   'Media types a contact form attachment may have; another type is refused (415)',
   false, 'TRX-347', NULL, NULL, NULL, 'forms'),
  ('web_uploads.mime_types.safety_evidence',
   '["image/jpeg","image/png","image/webp","image/heic","application/pdf"]', 'json',
   'Media types safety report evidence may have; another type is refused (415); PDF refused in production until the sanitiser exists',
   false, 'TRX-347', NULL, NULL, NULL, 'forms')
ON CONFLICT (key) DO NOTHING;

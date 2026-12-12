-- 0052 · MOD-04-API-04 (P-0387; TRX-204; GAP-MOD04-10, coordinator 12 Dec 2026): the limits
-- `POST /v1/media/upload-url` checks before it signs an upload.
--
-- 1. `media.upload.mime_types`: the media types accepted per upload kind (photo, clip,
--    voice_prompt). Another type is 415 `unsupported_media_type`. Each value is lower case and
--    fits the `media_assets.mime_type` CHECK.
-- 2. `media.upload.max_bytes`: the largest declared size per kind. Larger is 413
--    `payload_too_large`. Never above the schema's ceiling (`media_assets.bytes <= 104857600`);
--    the API also caps a higher value at that ceiling.
-- 3. `media.upload.url_ttl_seconds`: the life of a presigned upload URL, 60 to 3600 seconds.
--
-- The lists and sizes are PLACEHOLDER values (GAP-MOD04-10): the coordinator's proposal, to be
-- confirmed by the owner, and edited in A31 like any other key. The two lists are public: the
-- app checks a file before it asks for a URL (1MM-STD-21). The URL life is read by the API only.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse these rows (as for 0007).
--   * Additive; safe to run a second time. ON CONFLICT keeps a value already edited in A31.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('media.upload.mime_types',
   '{"photo":["image/jpeg","image/png","image/heic","image/heif"],"clip":["video/mp4","video/quicktime"],"voice_prompt":["audio/ogg","audio/opus","audio/mp4","audio/aac"]}',
   'json',
   'Media types accepted per upload kind by POST /v1/media/upload-url; another type is refused (415)',
   true, 'PM2, PM8, TRX-204', NULL, NULL, NULL, 'presence'),
  ('media.upload.max_bytes',
   '{"photo":15728640,"clip":104857600,"voice_prompt":2097152}',
   'json',
   'Largest declared upload in bytes per kind (at most 104857600, the media_assets ceiling); larger is refused (413)',
   true, 'PM2, PM8, TRX-204', NULL, NULL, 'bytes', 'presence'),
  ('media.upload.url_ttl_seconds', '600', 'int',
   'Life of a presigned upload URL from POST /v1/media/upload-url',
   false, 'PM2, TRX-204', 60, 3600, 'seconds', 'presence')
ON CONFLICT (key) DO NOTHING;

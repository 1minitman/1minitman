-- 0281 · MOD-00 follow-up (P-0993; TRX-768; GAP-MOD00-38 (b) and (c)): the storage port's two
-- remaining defaults become admin-managed keys. Phase: expand; data only.
--
-- GAP-MOD00-38 built the storage port with Recommendations and said to seed its keys "with the
-- first caller". Upload links never needed the generic key: each caller seeded its own
-- (`media.upload.url_ttl_seconds` 0052, `web_uploads.url_ttl_seconds` 0160, and the CMS and privacy
-- evidence keys), so `storage.upload_url_seconds` is superseded and not seeded (coordinator,
-- 25 Dec 2026). Two defaults are still read as constants by callers, and are seeded here at the
-- values the code uses today, so nothing changes until an admin edits them:
--   * `storage.download_url_seconds` (300): the life of a signed download link where no
--     per-purpose key exists (the member data export link, the age-check document, the privacy
--     export). Bounds 60..300: the console's GET links live at most 5 minutes [ADM A01].
--   * `vendors.r2.timeout_ms` (5000): the timeout of one server-side object-store call (head, put,
--     copy, delete), GAP-STD16-02's proposed default. Bounds 1000..30000.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the two keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('storage.download_url_seconds', '300', 'int',
   'Seconds a signed download link lives where no per-purpose key sets it (member export, age-check document, privacy export)',
   false, 'TRX-768', 60, 300, 'seconds', 'platform'),
  ('vendors.r2.timeout_ms', '5000', 'int',
   'Milliseconds one server-side object-store call (head, put, copy, delete) may take before it fails with provider_timeout',
   false, 'TRX-768', 1000, 30000, 'ms', 'platform')
ON CONFLICT (key) DO NOTHING;

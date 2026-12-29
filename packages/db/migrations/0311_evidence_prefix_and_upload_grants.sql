-- 0311 · P-1055 (TRX-831): evidence under its own key prefix, and app_api's UPDATE on web_uploads
-- narrowed to what it writes.
--
-- From the P-1052 uploads survey (coordinator's rulings, 26 Dec 2026):
--   * M11: a member's evidence (report and appeal screenshots, age-check documents) shared the
--     `u/<user>/<media>` prefix with profile photos. A new evidence upload is keyed
--     `e/<user>/<media>`; the insert policy allows exactly that key for kind `evidence` and the
--     old one for every other kind. Evidence stored before this keeps its `u/` key (the signer
--     accepts both). A bucket of its own is infra (recorded as a gap).
--   * Low: app_api could UPDATE any column of web_uploads, `scan_status` among them. It keeps
--     UPDATE only on the columns the contact form's attach sets (P-0962's grant map, unchanged
--     otherwise).
--
--   * Low: `media.complete` caps POST /v1/media/{id}/complete per member.
--
--   * Policies, grants and one policy row; safe on a live database and to run a second time.
--   * Down: restore 0077's media_assets_own_add; GRANT UPDATE ON web_uploads TO app_api; delete
--     the `media.complete` row.

DROP POLICY IF EXISTS media_assets_own_add ON media_assets;
CREATE POLICY media_assets_own_add ON media_assets FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND storage_key = (CASE WHEN kind = 'evidence' THEN 'e/' ELSE 'u/' END)
                                || user_id::text || '/' || id::text);

-- The role statements are guarded, as a migration may run before the roles exist (CI's clean
-- database); roles.sql makes the same change after its blanket grant.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    REVOKE UPDATE ON web_uploads FROM app_api;
    GRANT UPDATE (attached_to_type, attached_to_id) ON web_uploads TO app_api;
  END IF;
END $$;

-- Low: POST /v1/media/{id}/complete had no rate limit, and each call reads the stored object
-- whole (up to the upload cap) to check its SHA-256. Twice `media.upload`'s hourly count: one
-- complete per upload, with room for a retry.
INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('media.complete', 'account', 60, 3600, NULL, 'POST /v1/media/{id}/complete',
   'Upload completions a member may make an hour; each reads the stored object whole (TRX-831)')
ON CONFLICT (key) DO NOTHING;

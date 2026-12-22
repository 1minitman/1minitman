-- 0237 · MOD-15-API-05 (P-0769; TRX-544), as ruled by api-coordinator on 22 Dec 2026. Phase:
-- expand; columns, one CHECK and two seeds on `media_library`, no new table.
--
-- The A28 media library's admin API (upload URL, complete, list with usage, edit) needs what the
-- baseline table lacks:
--   * `version` and `updated_at`: an edit takes `If-Match` (412 on a stale tag), as every other
--     CMS edit does [ADM §1.4]. The API bumps both on each change.
--   * `status`: 'uploading' from the upload URL until the complete check passes (the object is in
--     quarantine with the declared size, type, SHA-256 and file signature), then 'ready'; a
--     mismatch leaves it 'rejected'. The publish validator refuses media that is not ready (Q1).
--     Rows made before 0237 (fixtures, imports) are taken as ready.
--   * `sha256`: the declared digest, checked on complete (as member media and privacy evidence).
--   * `ck_media_library_cms_key`: rule 15, member photos never enter the library. Every key the
--     API makes is `cms/{id}/{name}`; member media live under `u/` in `media_assets`.
--   * `cms.media.mime_types` and `cms.media.max_bytes`: the accepted types and the size ceiling per
--     kind (server-only, approved values). SVG, font and zip have no entry: they are refused until
--     `cms.media.process` sanitises or signature-checks them (GAP-MOD15-27).
-- Rule 6's CHECKs (alt or decorative, a licence reference, consent for a real person, a release
-- for a model licence) are the baseline's; a model under another licence is GAP-MOD15-28.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new rows (as for 0007).
--   * Safe to run a second time.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'media_library'
                    AND column_name = 'status') THEN
    ALTER TABLE media_library
      ADD COLUMN status text NOT NULL DEFAULT 'uploading'
        CONSTRAINT ck_media_library_status CHECK (status IN ('uploading', 'ready', 'rejected'));
    -- Only when the column is first added: rows that existed before 0237 are in use already.
    UPDATE media_library SET status = 'ready';
  END IF;
END $$;

ALTER TABLE media_library ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
ALTER TABLE media_library ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE media_library ADD COLUMN IF NOT EXISTS sha256 text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_media_library_version') THEN
    ALTER TABLE media_library ADD CONSTRAINT ck_media_library_version CHECK (version >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_media_library_sha256') THEN
    ALTER TABLE media_library
      ADD CONSTRAINT ck_media_library_sha256 CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

-- Rule 15 in the database: exactly the key the API builds, cms/{uuid}/{file name} (the file name
-- as the contract allows it: no slash, so no `..` segment), never a member's u/... key. Added NOT
-- VALID and validated only when every existing row fits: nothing wrote media_library before this
-- migration, so a hosted database should hold none, but a hand-made row must not fail the deploy;
-- one that does not fit is named in a notice and the constraint still holds for every new write.
DO $$
DECLARE
  v_bad bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_media_library_cms_key') THEN
    ALTER TABLE media_library
      ADD CONSTRAINT ck_media_library_cms_key CHECK (storage_key ~
        '^cms/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$')
      NOT VALID;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conname = 'ck_media_library_cms_key' AND NOT convalidated) THEN
    SELECT count(*) INTO v_bad FROM media_library
     WHERE storage_key !~
       '^cms/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$';
    IF v_bad = 0 THEN
      ALTER TABLE media_library VALIDATE CONSTRAINT ck_media_library_cms_key;
    ELSE
      RAISE NOTICE 'ck_media_library_cms_key left NOT VALID: % existing row(s) outside cms/{uuid}/{name}', v_bad;
    END IF;
  END IF;
END $$;

COMMENT ON COLUMN media_library.status IS
  'P-0769 (0237): uploading from the upload URL until the complete check passes, then ready; rejected on a mismatch. Only ready media publishes.';
COMMENT ON COLUMN media_library.version IS
  'P-0769 (0237): bumped on each edit; the admin API''s If-Match tag.';
COMMENT ON CONSTRAINT ck_media_library_cms_key ON media_library IS
  'MOD-15 rule 15 (P-0769): only the CMS''s own uploads, keyed cms/{uuid}/{file name} as the API builds them, never a member''s media (u/...).';

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
 ('cms.media.mime_types',
  '{"image": ["image/jpeg", "image/png", "image/webp"], "illustration": ["image/png", "image/webp"], "video": ["video/mp4"], "document": ["application/pdf"]}',
  'json', 'The media types the A28 media library accepts, per kind (a kind with no entry is refused; SVG, font and zip until cms.media.process checks them, GAP-MOD15-27)',
  false, 'P-0769', 'cms'),
 ('cms.media.max_bytes',
  '{"image": 10485760, "illustration": 5242880, "video": 104857600, "document": 20971520}',
  'json', 'The largest A28 media library upload, in bytes, per kind', false, 'P-0769', 'cms')
ON CONFLICT (key) DO NOTHING;

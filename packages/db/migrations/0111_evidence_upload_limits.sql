-- 0111 · MOD-04-API-followup-evidence-upload-kind (P-0503; TRX-292; GAP-MOD04-27, GAP-MOD04-43,
-- GAP-MOD09-61; coordinator 14 Dec 2026; owner decision 14 Dec 2026, relayed by api-coordinator,
-- for the values). Phase: expand. The member may upload `evidence` (an ID for an age check, an
-- appeal's screenshot) through `POST /v1/media/upload-url`; this migration holds its limits.
--
-- 1. `media.upload.mime_types` and `media.upload.max_bytes` take an `evidence` entry next to the
--    profile kinds, at the owner's values: JPEG, PNG, HEIC and PDF, at most 10 MB (10485760
--    bytes) each. An entry already there (edited in A31) is kept. Cleared (absent or JSON null),
--    an evidence upload answers 503 and the profile kinds work as before.
-- 2. `appeals.evidence_max`: how many evidence files one appeal may carry (TRX-101); the owner's
--    5. Cleared (JSON null), appeal evidence answers 503. Group `safety`, as the other appeals keys
--    (0065).
-- 3. `media_assets.mime_type`: the baseline CHECK took image, video and audio types only, so a PDF
--    row could not exist. It now also takes `application/pdf`, for `evidence` alone; a photo, clip
--    or voice row with a PDF type is still refused. Added NOT VALID, then validated, so the table
--    is not locked for the scan. A PDF can carry scripts, attachments and metadata: the real
--    transcoder must sanitise it before it reaches `originals` (GAP-MOD04-43, SECURITY, blocks PDF
--    evidence in production); until then only the placeholder, off in production, handles one.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Additive; safe to run a second time. ON CONFLICT keeps a value already edited in A31, and an
--     evidence entry already present is left as it is.
--   * Down: drop the evidence entries and the key; put the baseline mime CHECK back once no PDF row
--     is left.

-- 1 ------------------------------------------------------------------------------------------
UPDATE remote_config
   SET description = 'Media types accepted per upload kind by POST /v1/media/upload-url; another type is refused (415). The evidence entry (ID documents, appeal screenshots and PDFs) is cleared to stop evidence uploads (503)',
       value = CASE WHEN value ? 'evidence' THEN value
                    ELSE value || jsonb_build_object('evidence',
                           jsonb_build_array('image/jpeg', 'image/png', 'image/heic', 'application/pdf'))
               END
 WHERE key = 'media.upload.mime_types';
UPDATE remote_config
   SET description = 'Largest declared upload in bytes per kind (at most 104857600, the media_assets ceiling); larger is refused (413). The evidence entry is cleared to stop evidence uploads (503)',
       value = CASE WHEN value ? 'evidence' THEN value
                    ELSE value || jsonb_build_object('evidence', 10485760)
               END
 WHERE key = 'media.upload.max_bytes';

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('appeals.evidence_max', '5', 'int',
   'Most evidence files one appeal may carry (cleared: appeal evidence answers 503)',
   true, 'TRX-101, P-0503', 1, NULL, 'files', 'safety')
ON CONFLICT (key) DO NOTHING;

-- 3 ------------------------------------------------------------------------------------------
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_mime_type_evidence_check;
ALTER TABLE media_assets
  ADD CONSTRAINT media_assets_mime_type_evidence_check
    CHECK (mime_type ~ '^(image|video|audio)/[a-z0-9.+-]+$'
           OR (kind = 'evidence' AND mime_type = 'application/pdf')) NOT VALID;
ALTER TABLE media_assets VALIDATE CONSTRAINT media_assets_mime_type_evidence_check;
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_mime_type_check;

-- 0344 · P-1187 (TRX-961; GAP-MOD15-39), as ruled by api-coordinator on 28 Dec 2026.
-- Phase: expand; two nullable columns on media_library, one CHECK, one foreign key, two partial
-- indexes. No data change, no grant change.
--
-- A story share's photos (P-1179, 0343: `web_uploads` of purpose `story_photo` attached to the
-- share's `contact_submissions` row) reach a story only through `POST /admin/v1/cms/stories/{id}/
-- photos`: an editor ticks that no third party or minor is shown (GAP-MOD15-39), and the API copies
-- each clean, stripped JPEG to a new library item, `cms/{id}/story-photo-N.jpg`, which
-- cms.media.process then re-hashes and renders. These columns say where such an item came from:
--
-- 1. media_library.source_upload_id: the web upload it was copied from. No foreign key: P-1179
--    deletes the raw upload row when a partner withdraws, and the library item must keep its
--    provenance until its own deletion. Unique where set (uq_media_library_source_upload): an upload
--    is promoted once, so a repeat answers the existing item.
-- 2. media_library.source_story_id: the story it was promoted for, REFERENCES stories ON DELETE SET
--    NULL. Only an item whose source_story_id is the story may be in its photo_ids (the API refuses
--    any other on save and on publish), and stories.withdraw, the cms-media retention part and the
--    API's unarchive refusal find a withdrawn story's photos by it, so a photo an editor dropped
--    from photo_ids is still deleted within 24 h of a withdrawal. idx_media_library_source_story
--    serves those reads and the foreign key's ON DELETE.
-- 3. ck_media_library_story_source: an item promoted for a story names its upload. The ruling asked
--    for "both null or both set"; that cannot hold together with ON DELETE SET NULL, which nulls
--    source_story_id alone when a story row is deleted (the CHECK would then refuse the story's
--    DELETE). So the CHECK is one-way: source_story_id set implies source_upload_id set. An item
--    whose story was deleted keeps its source_upload_id, so its upload still cannot be promoted a
--    second time. Recorded in P-1187 for the coordinator.
--
-- Grants: none. app_admin_api already has SELECT, INSERT, UPDATE and DELETE on media_library,
-- stories, story_consents and web_uploads, and the worker on media_library, through roles.sql's
-- table grants, which cover new columns (proven in change-set-0344.test.ts).
--
-- Run notes
--   * Safe on a live database: nullable columns without defaults (no rewrite), a CHECK and a foreign
--     key that every existing row meets (both columns NULL), and partial indexes on a small table.
--   * Safe to run a second time (IF NOT EXISTS; the constraints are added only when missing).
--   * No statement names a role.
--   * After this file, regenerate packages/db/src/generated/migrations.ts
--     (`pnpm db:migrations-manifest`).
--   * Down: ALTER TABLE media_library DROP CONSTRAINT ck_media_library_story_source,
--     DROP CONSTRAINT fk_media_library_source_story, DROP COLUMN source_story_id,
--     DROP COLUMN source_upload_id (the indexes go with the columns). Promoted items stay in the
--     library as ordinary items.

-- 1, 2 ---------------------------------------------------------------------------------------
ALTER TABLE media_library
  ADD COLUMN IF NOT EXISTS source_upload_id uuid,
  ADD COLUMN IF NOT EXISTS source_story_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.media_library'::regclass
                    AND conname = 'fk_media_library_source_story') THEN
    ALTER TABLE media_library ADD CONSTRAINT fk_media_library_source_story
      FOREIGN KEY (source_story_id) REFERENCES stories (id) ON DELETE SET NULL;
  END IF;
  -- 3
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.media_library'::regclass
                    AND conname = 'ck_media_library_story_source') THEN
    ALTER TABLE media_library ADD CONSTRAINT ck_media_library_story_source
      CHECK (source_story_id IS NULL OR source_upload_id IS NOT NULL);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_media_library_source_upload
  ON media_library (source_upload_id) WHERE source_upload_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_media_library_source_story
  ON media_library (source_story_id) WHERE source_story_id IS NOT NULL;

COMMENT ON COLUMN media_library.source_upload_id IS
  'The story share upload (web_uploads.id, purpose story_photo) this item was promoted from; no foreign key, as the raw upload is deleted at a withdrawal (P-1179). Unique where set: an upload is promoted once. P-1187, migration 0344.';
COMMENT ON COLUMN media_library.source_story_id IS
  'The story this item was promoted for (POST /admin/v1/cms/stories/{id}/photos). Only such an item may be in the story''s photo_ids; a withdrawal deletes it within 24 h whether or not photo_ids still names it. P-1187, migration 0344.';

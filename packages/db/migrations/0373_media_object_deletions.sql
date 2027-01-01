-- 0373 · P-1394 (TRX-1169; coordinator, 1 Jan 2027): storage objects whose delete must be retried.
-- Phase: expand; one table added.
--
-- An object in R2 is deleted after the transaction that drops its row commits, so no transaction
-- waits on R2 (P-1390, TRX-1165). That transaction also writes one row here per object key; the
-- row goes once the object is gone. A delete that fails leaves its row, and the worker's retry
-- (`retention.purge`, its CMS media part) tries again on each run, counting `attempts`; `ops.checks`
-- raises one alert while a row has failed three times or more. Nothing can reach an object once
-- its row is gone, but a story photo a member withdrew, and a rendition a cached URL still names,
-- must not stay for good.
--
-- `source` names what asked for the delete, so other deletes (P-1393's worker purges) can use the
-- table: `story_photo_unpromote` now. No member data: the bucket and key only (`cms/{id}/…` for the
-- library's items). Row-level security is forced with no policy, so the member API reaches nothing;
-- roles.sql gives the admin API SELECT, INSERT and DELETE, and the worker SELECT, UPDATE and DELETE.
--
--   * Down: DROP TABLE media_object_deletions.

CREATE TABLE IF NOT EXISTS media_object_deletions (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  bucket           text NOT NULL,
  storage_key      text NOT NULL,
  source           text NOT NULL,
  requested_at     timestamptz NOT NULL DEFAULT now(),
  attempts         integer NOT NULL DEFAULT 0,
  last_attempt_at  timestamptz,
  CONSTRAINT ck_media_object_deletions_bucket
    CHECK (bucket = ANY (ARRAY['quarantine', 'originals', 'variants'])),
  -- ANY (ARRAY[...]), not IN: a one-value IN is stored as `=`, and the list grows (P-1393).
  CONSTRAINT ck_media_object_deletions_source
    CHECK (source = ANY (ARRAY['story_photo_unpromote'])),
  CONSTRAINT ck_media_object_deletions_key CHECK (length(storage_key) BETWEEN 1 AND 1024),
  CONSTRAINT ck_media_object_deletions_attempts CHECK (attempts >= 0),
  CONSTRAINT uq_media_object_deletions_object UNIQUE (bucket, storage_key)
);
CREATE INDEX IF NOT EXISTS idx_media_object_deletions_requested
  ON media_object_deletions (requested_at);
COMMENT ON TABLE media_object_deletions IS
  'P-1394 (TRX-1169): storage objects to delete after the transaction that dropped their row; a row goes once its object is gone. retention.purge retries, counting attempts; ops.checks alerts at three. PII: none (bucket and key only).';
ALTER TABLE media_object_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_object_deletions FORCE ROW LEVEL SECURITY;

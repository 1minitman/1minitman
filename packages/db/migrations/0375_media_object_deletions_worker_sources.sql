-- 0375 · P-1393 (TRX-1168; coordinator, 1 Jan 2027): the worker's purges list their storage deletes.
-- Phase: expand; two CHECK lists widened, nothing else.
--
-- The worker's purges delete their objects in R2 after the transaction that drops (or releases)
-- the row commits, so no transaction waits on R2 (P-1390, TRX-1165). That transaction lists each
-- object in media_object_deletions (0373, P-1394); the row goes once its object is gone, and a
-- failed delete stays for the retry in `retention.purge`. roles.sql now lets the worker add rows.
--
-- `source` gains every worker purge at once, P-1406's (TRX-1181) included, so that task needs no
-- migration of its own:
--   media_purge            retention.purge media part, and erasure.run (MOD-04; P-1393)
--   media_upload_abandon   the same part, an upload never completed (P-1393)
--   cms_media_purge        retention.purge cms-media part (MOD-15; P-1393)
--   age_check_id_purge     retention.purge age-check-ids part (MOD-09; P-1393)
--   applications_purge     applications.purge (P-1406)
--   contact_retention      contact.retention (P-1406)
--   stories_withdraw       stories.withdraw (P-1406)
--   web_uploads_purge      web_uploads.purge (P-1406)
-- `bucket` gains the two an evidence file is deleted from through the evidence targets (P-1258,
-- TRX-1032): `evidence_quarantine` and `evidence_originals` (the evidence bucket, and the media
-- `originals` while a copy from before it was set may remain). Website uploads live in the media
-- quarantine bucket: `quarantine`.
--
--   * Down: restore 0373's two CHECKs (after removing rows with the new values).

ALTER TABLE media_object_deletions
  DROP CONSTRAINT IF EXISTS ck_media_object_deletions_bucket,
  ADD CONSTRAINT ck_media_object_deletions_bucket
    CHECK (bucket = ANY (ARRAY['quarantine', 'originals', 'variants',
                               'evidence_quarantine', 'evidence_originals'])),
  DROP CONSTRAINT IF EXISTS ck_media_object_deletions_source,
  ADD CONSTRAINT ck_media_object_deletions_source
    CHECK (source = ANY (ARRAY['story_photo_unpromote', 'media_purge', 'media_upload_abandon',
                               'cms_media_purge', 'age_check_id_purge', 'applications_purge',
                               'contact_retention', 'stories_withdraw', 'web_uploads_purge']));
COMMENT ON TABLE media_object_deletions IS
  'P-1394 (TRX-1169), P-1393 (TRX-1168): storage objects to delete after the transaction that dropped their row; a row goes once its object is gone. The admin API and the worker list them; retention.purge retries, counting attempts; ops.checks alerts at three. PII: none (bucket and key only).';

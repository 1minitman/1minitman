-- 0310 · Upload hardening and the age-check ID's retention (P-1053; TRX-829), as planned with
-- api-coordinator on 25 Dec 2026. Phase: expand; data and a column comment only.
--
-- 1. Upload URL life (H1). Every presigned upload is create-only since P-1053 (`If-None-Match: *`
--    is signed in, so R2 refuses a second PUT once the object exists); the URL's life is also
--    shortened from 600 to 300 seconds, so a URL that leaks is usable for less time:
--      * `media.upload.url_ttl_seconds` (0052; member media, and the CMS library and privacy
--        evidence uploads, which read the same key),
--      * `web_uploads.url_ttl_seconds` (0160; the website's uploads).
--    Each is changed only where it still holds the seeded 600, so a value an admin set is kept.
--    No other upload key is seeded: the CMS and privacy evidence uploads have none of their own.
-- 2. `retention.age_check_id_days` = 365 (H2): how long after its decision the ID a member sent for
--    an age check is kept. 1MM-DB-06 §4 keeps the age-check ID "12 months after the decision" with
--    Counsel as the basis, so the value is counsel's: an int, server-only, bounded 1..365 (an admin
--    may shorten the period, never extend it past the source), in group `privacy` beside
--    `retention.report_evidence_months` (0204). `retention.purge` reads it (the age-check ID part,
--    apps/worker/src/retention/age-check-ids.ts): past it the ID's files are deleted, its asset
--    released and `age_verification_requests.media_id` cleared, unless a legal hold keeps it. The
--    part's first run takes every ID already past the window, so no data migration is needed.
-- 3. The comment on `age_verification_requests.media_id` (0097 said the ID is deleted on the
--    decision; no code did that) now says what is done: kept 12 months after the decision (DB-06),
--    then purged.
--
-- Run notes
--   * Data and a comment only; safe on a live database and to run a second time (a second run
--     changes nothing: the TTL updates match only 600, the key insert does nothing on conflict).
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the writes (as for 0007).
--   * No statement names a role: the worker reads remote_config through its existing column grant
--     (key, value; roles.sql).
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: set the two TTL keys back to 600 where they hold 300; DELETE FROM remote_config WHERE
--     key = 'retention.age_check_id_days'; restore 0097's comment on the column.

-- 1 ------------------------------------------------------------------------------------------
UPDATE remote_config SET value = '300'::jsonb
 WHERE key IN ('media.upload.url_ttl_seconds', 'web_uploads.url_ttl_seconds')
   AND value = '600'::jsonb;

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('retention.age_check_id_days', '365', 'int',
   'Days after an age check is decided that the ID the member sent is kept before retention.purge deletes it (DB-06: 12 months; legal holds keep it). The value is set by counsel: changing it is the owner''s and legal''s decision, at most 365',
   false, 'TRX-829; DB-06', 1, 365, 'days', 'privacy')
ON CONFLICT (key) DO NOTHING;

-- 3 ------------------------------------------------------------------------------------------
COMMENT ON COLUMN age_verification_requests.media_id IS 'The ID document the member sent (media kind evidence; opened only under age_checks.view_document). Kept 12 months after the decision (retention.age_check_id_days, 1MM-DB-06 §4), then retention.purge deletes its files, releases the asset and clears this column. GAP-MOD09-01, migration 0097; P-1053, migration 0310.';

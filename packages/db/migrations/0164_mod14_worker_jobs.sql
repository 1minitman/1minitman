-- 0164 · MOD-14-WRK-01 (P-0567; TRX-352): the MOD-14 worker jobs (plan §4.2 "Jobs", §8 row 9,
-- rule 20), as ruled by api-coordinator on 15 Dec 2026. Phase: expand; a widened CHECK, one config
-- key and catalogue data.
--
-- 1. `legal_holds.scope_kind` gains 'contact_submission', so `contact.retention` and
--    `web_uploads.purge` can keep a submission (and its uploads) under a hold. The baseline CHECK
--    is unnamed; PostgreSQL names a one-column CHECK `<table>_<column>_check`, so it is
--    `legal_holds_scope_kind_check`. MOD-16 (the holds console) adopts the new kind.
-- 2. `web_uploads.orphan_hours`: how long an upload attached to no submission is kept (24 h, the
--    baseline comment on `web_uploads`); bounds 1–168. Not public.
-- 3. `web_uploads.scan` (GAP-MOD14-15): the catalogue row, as migration 0138 seeds it on another
--    branch (whichever lands first inserts it; ON CONFLICT keeps the other), then set for this
--    design: a sweep every 5 minutes of pending uploads, safe to run now (not destructive).
-- 4. The cron of the four MOD-14 jobs (UTC), as 0064 does: `web_uploads.purge` hourly at :17,
--    `contact.retention` daily at 03:40, `help.stale_review` daily at 06:10, `web_uploads.scan`
--    every 5 minutes. Each UPDATE leaves a cron an operator already set.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007 and 0062.
--   * The new CHECK only allows more; the existing rows already meet it.
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited, and each
--     cron UPDATE leaves a set cron alone.
--   * Down: re-add the CHECK without 'contact_submission' (after releasing any such hold), delete
--     the config key, set the four crons back to NULL.

ALTER TABLE legal_holds
  DROP CONSTRAINT legal_holds_scope_kind_check,
  ADD CONSTRAINT legal_holds_scope_kind_check
    CHECK (scope_kind IN ('user', 'report', 'conversation', 'contact_submission'));

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('web_uploads.orphan_hours', '24', 'int',
   'Hours a website upload attached to no submission is kept before web_uploads.purge deletes it',
   false, 'TRX-352', 1, 168, 'hours', 'forms')
ON CONFLICT (key) DO NOTHING;

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron) VALUES
 ('web_uploads.scan','on upload complete','Scan a document upload with ClamAV; images are re-encoded instead (DEC-036)','A29', false,false,true,'TR §6.1; TRX-087; DEC-036; P-0537', NULL)
ON CONFLICT (name) DO NOTHING;

UPDATE worker_jobs
   SET schedule = 'every 5 minutes',
       description = 'Sweep pending website uploads: magic-byte check, then the scanner port; placeholder until the ClamAV PR (DEC-036)',
       run_now_allowed = true
 WHERE name = 'web_uploads.scan';

UPDATE worker_jobs SET cron = '17 * * * *' WHERE name = 'web_uploads.purge' AND cron IS NULL;
UPDATE worker_jobs SET cron = '40 3 * * *' WHERE name = 'contact.retention' AND cron IS NULL;
UPDATE worker_jobs SET cron = '10 6 * * *' WHERE name = 'help.stale_review' AND cron IS NULL;
UPDATE worker_jobs SET cron = '*/5 * * * *' WHERE name = 'web_uploads.scan' AND cron IS NULL;

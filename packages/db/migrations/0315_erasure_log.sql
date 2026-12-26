-- 0315 · MOD-00 follow-up (P-1060; TRX-836; P-1057 survey B1 and B2; 1MM-DB-06 §10.2): the erasure
-- log kept outside the database. Phase: expand.
--
-- 1MM-DB-06 §10.2: after any restore, every erasure executed after the backup is applied again and
-- every purge is run before the database serves traffic, from a list kept outside the database. The
-- worker writes one small object per executed erasure to the `backups` bucket
-- (`erasure-log/<executed_at>_<deletion_id>.json`: ids and the time only, never member data);
-- `replay-erasures.ts` reads it after a restore.
--
-- 1. account_deletions.erasure_logged_at: when the erasure's log object was stored. NULL on an
--    executed row means the object is still to be written: `erasure.run` writes it at the start of
--    its next run, so a failed write is retried and never undoes the erasure.
--
-- Grants: the worker keeps its table grants on account_deletions (roles.sql revokes writes from
-- app_api only), so no column grant is needed.
--
-- Run notes
--   * No data changes. Safe on a live database and to run a second time (ADD COLUMN IF NOT EXISTS).
--   * Rows executed before this file have a NULL erasure_logged_at: the first run of `erasure.run`
--     after it writes their log objects (in batches).
--   * Down: ALTER TABLE account_deletions DROP COLUMN IF EXISTS erasure_logged_at;

ALTER TABLE account_deletions ADD COLUMN IF NOT EXISTS erasure_logged_at timestamptz;
COMMENT ON COLUMN account_deletions.erasure_logged_at IS
  'P-1060 (0315, TRX-836): when erasure.run stored this executed erasure in the erasure log outside the database (1MM-DB-06 §10.2). NULL on an executed row: still to be written.';

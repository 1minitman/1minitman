-- 0095 · remote_config grants bounded per role (MOD-00-DB-followup-remote-config-grant, P-0476;
-- TRX-271; GAP-DB05-08, coordinator 13 Dec 2026). Phase: contract; grants only, no data.
--
-- roles.sql's blanket table grant gave the member API, the admin API and the worker SELECT,
-- INSERT, UPDATE and DELETE on remote_config, with no row-level security. Only the console
-- changes a value; every other login only reads, and only some columns:
--
-- 1. app_api (member API: the /config bootstrap and the stores that read one key) reads key,
--    value, value_type and is_public. No write.
-- 2. app_worker (jobs reading one key) reads key and value. No write.
-- 3. app_admin_api (console config A24 / A31 and the admin stores) reads every column and changes
--    a value through the approval path: UPDATE of value, version, approval_id and updated_by
--    (updated_at is set by trg_rconfig_upd, which needs no grant). The same UPDATE grant lets it
--    lock the row (SELECT ... FOR UPDATE).
-- 4. Nobody but the owner inserts or deletes a key: keys come from migrations.
--
-- config_int() and the triggers that read remote_config run with the caller's grants and touch
-- only key and value, which every role keeps. enforce_config_approval() runs on a write, which
-- only the admin API makes.
--
-- roles.sql repeats these lines after its blanket grant, so a roles run never widens them again.
--
-- Run notes
--   * Safe on a live database: a REVOKE and column GRANTs; no table rewrite, no lock beyond the
--     catalogue's.
--   * Safe to run a second time.
--   * Down: GRANT SELECT, INSERT, UPDATE, DELETE ON remote_config TO app_api, app_admin_api,
--     app_worker.

-- On a fresh cluster the app roles come later (`pnpm db:roles`, which applies the same lines); on
-- one that has them, each role present is bounded here (as 0042).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    REVOKE ALL ON remote_config FROM app_api;
    GRANT SELECT (key, value, value_type, is_public) ON remote_config TO app_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    REVOKE ALL ON remote_config FROM app_worker;
    GRANT SELECT (key, value) ON remote_config TO app_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    REVOKE ALL ON remote_config FROM app_admin_api;
    GRANT SELECT ON remote_config TO app_admin_api;
    GRANT UPDATE (value, version, approval_id, updated_by) ON remote_config TO app_admin_api;
  END IF;
END $$;

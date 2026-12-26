-- 0323 · P-1087 (TRX-863): alerts reach people; the worker's liveness is visible; vendor-down
-- alerts; readiness checks migrations. Findings #1, #3, #5 and #14 of the P-1082 survey.
--
-- Coordinator rulings (26 Dec 2026):
--   * `vendor.down_threshold` (3 probes, 1..60): that many failed probes of a vendor in a row
--     raise `vendor.down` to the super admins, once per outage; the first good probe after it
--     raises `vendor.recovered`. Only vendors with a `probe_url` are probed (GAP-MOD02-32).
--   * migration_applied(text): the member API's readiness asks whether the newest migration its
--     code knows (packages/db/src/generated/migrations.ts) is in schema_migrations, which stays
--     revoked from every app login (roles.sql). "Behind" is only that file missing; a database
--     ahead of the code (a rolling deploy) passes. SECURITY DEFINER, EXECUTE for app_api only.
--
-- Run notes
--   * One key and one function; safe on a live database and to run a second time (a value an
--     editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts
--     (`pnpm db:config-keys`) and packages/db/src/generated/migrations.ts
--     (`pnpm db:migrations-manifest`).
--   * The role statement is guarded, as a migration may run before the roles exist (CI's clean
--     database); roles.sql grants the same.
--   * Down: drop the function; delete the key.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('vendor.down_threshold', '3', 'int',
   'Consecutive failed probes of a vendor that tell the super admins it is down (vendor.down); the first good probe after it tells them it recovered',
   false, 'TRX-863', 1, 60, 'probes', 'vendors')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION migration_applied(p_name text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name = p_name)
$$;
COMMENT ON FUNCTION migration_applied(text) IS
  'P-1087 (TRX-863): true when the named migration file is in schema_migrations. The member API''s readiness probe asks for the newest file its code knows; the ledger itself stays closed to app logins. SECURITY DEFINER, EXECUTE for app_api only.';
REVOKE ALL ON FUNCTION migration_applied(text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION migration_applied(text) TO app_api;
  END IF;
END $$;

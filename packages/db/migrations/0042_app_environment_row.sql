-- MOD-00-OPS-followup-app-env-settings-row (P-0331; TRX-187, amending TRX-056; GAP-MOD00-45 (a)).
--
-- The database's environment marker becomes a row, written only by the migration role. On the
-- hosted database (Neon) `ALTER ROLE … SET app.env` and `ALTER DATABASE … SET app.env` are
-- refused (only a superuser may set the parameter there), so the logins could not carry the
-- marker TRX-056 relied on. The owner decided the design on 11 Dec 2026.
--
-- 1. app_environment: at most one row (`id` is true or nothing), `env` one of development,
--    staging, production. The migration writes no row: it cannot know which database it runs
--    on, and a wrong guess is worse than none. The owner sets it once per hosted database, as
--    the migrator (infra/README.md, bootstrap). Local and test databases have none.
-- 2. Every login may read it; none but its owner (the migrator) may write it. The app roles'
--    default privileges grant writes on new tables, so they are revoked here and again in
--    roles/roles.sql, which re-grants writes on every table when it runs.
-- 3. app_env(): the row when there is one, which no login can override with SET; otherwise the
--    `app.env` setting and then 'development', as before. With no row nothing changes: the
--    transaction helpers' APP_ENV fallback and the tests' SET still decide. Its search path is
--    pinned (public, then pg_temp), so a temporary table cannot stand in for the row.
--
-- Run notes
--   * Additive; safe on a live database. With no row, app_env() answers as it did.

CREATE TABLE app_environment (
  id     boolean PRIMARY KEY DEFAULT true CHECK (id),
  env    text NOT NULL CHECK (env IN ('development', 'staging', 'production')),
  set_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE app_environment IS 'The database''s environment, one row at most, written only by the migration role and set once per hosted database by the owner; app_env() reads it before the app.env setting. Migration 0042, TRX-187 (amends TRX-056), GAP-MOD00-45.';

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app_environment FROM PUBLIC;
GRANT SELECT ON app_environment TO PUBLIC;
-- On a fresh cluster the app roles come later (`pnpm db:roles`); on one that has them, their
-- default privileges have just granted writes on this table.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['app_api', 'app_admin_api', 'app_worker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app_environment FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- The search path is pinned with pg_temp last and the table qualified: by default a session's
-- temporary schema is searched first, so any login could otherwise shadow the row with a
-- temporary table of the same name (as is_blocked_pair() in migration 0007).
CREATE OR REPLACE FUNCTION app_env() RETURNS text LANGUAGE sql STABLE
SET search_path = public, pg_temp AS $$
  SELECT coalesce(
    (SELECT env FROM public.app_environment),
    nullif(current_setting('app.env', true), ''),
    'development'
  );
$$;
COMMENT ON FUNCTION app_env() IS 'Environment name (development | staging | production): the app_environment row when there is one (migration 0042, TRX-187), else the app.env setting, else development. enforce_config_approval() only enforces four-eyes in production (AD-05).';

-- P-1144 (TRX-918; coordinator ruling, 27 Dec 2026): a statement limit per login, so every query of
-- a pool is bounded, also those that run outside the transaction helpers (which set the same value
-- for their own transactions). A role setting applies when a server connection opens as that
-- login, through Neon's pooler too, and never leaks between requests. The groups cannot log in and
-- settings are not inherited, so it is set on each login in the group: member API 5 s, admin API
-- 15 s, worker 120 s; the migration, queue, read-only and backup logins get none. IN DATABASE keeps
-- it to this database: logins are cluster-wide, and the local cluster holds every test database.
-- A login this role may not alter is reported with a warning and left for the owner (infra/README.md).
-- Its own file, applied by `pnpm db:roles` after roles.sql and the local logins, so that on a fresh
-- local or CI cluster the logins exist when it runs; on a hosted database they were made at bootstrap.
-- P-1397 (TRX-1172): the same limit bounds how long a session of these logins may sit idle inside a
-- transaction (idle_in_transaction_session_timeout), so a raw transaction outside the helpers (which
-- set it for their own, P-1390) can no longer hold its locks and connection while it waits on
-- something else. A transaction that must wait raises its own limit with allowIdle. Hosted
-- databases pick it up on their next deploy, when `db:roles` runs.
DO $$
DECLARE
  spec record;
  login name;
  setting text;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES ('app_api', '5000ms'), ('app_admin_api', '15000ms'), ('app_worker', '120000ms'))
      AS t(grp, limit_value)
  LOOP
    FOR login IN
      SELECT r.rolname FROM pg_auth_members m
        JOIN pg_roles g ON g.oid = m.roleid AND g.rolname = spec.grp
        JOIN pg_roles r ON r.oid = m.member AND r.rolcanlogin
    LOOP
      FOREACH setting IN ARRAY ARRAY['statement_timeout', 'idle_in_transaction_session_timeout']
      LOOP
        BEGIN
          EXECUTE format('ALTER ROLE %I IN DATABASE %I SET %I = %L',
                         login, current_database(), setting, spec.limit_value);
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE WARNING '% not set for login % (group %): % may not alter it; the owner sets it (infra/README.md, P-1144)',
            setting, login, spec.grp, current_user;
        END;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;

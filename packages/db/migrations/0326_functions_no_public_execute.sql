-- 0326 · P-1092 (TRX-868; follows P-1091, TRX-867): no function of ours is executable by PUBLIC.
-- PostgreSQL gives PUBLIC EXECUTE on every new function; definer functions revoke it one by one,
-- but 35 functions kept it: 16 trigger functions and 19 invoker helpers. This takes PUBLIC's
-- EXECUTE off every function in `public` an extension does not own (PostGIS, citext and pgcrypto
-- keep theirs), and grants the helpers back to the roles that reach them today, so no app login
-- loses anything:
--   * the 19 helpers to app_api, app_admin_api and app_worker (six of them run inside column
--     defaults, row policies, a view or check constraints, where the acting role needs EXECUTE;
--     the rest are called by app code or by invoker functions running with the caller's rights);
--   * app_current_user_id(), app_env() and compute_member_role() to app_readonly, whose reads go
--     through those row policies and that view;
--   * no trigger function: firing a trigger never checks EXECUTE, only creating one does.
-- The grants are repeated in roles.sql, as CI's clean database runs the roles after migrating.
--
-- Not done here (coordinator, 26 Dec 2026): ALTER DEFAULT PRIVILEGES … REVOKE EXECUTE ON FUNCTIONS
-- FROM PUBLIC. PostgreSQL cannot revoke that default per schema, only per creating role across all
-- schemas, so a later extension install or upgrade on a hosted database would leave its functions
-- closed to the app roles. app-api-grants.test.ts catches any new function executable by PUBLIC
-- in CI instead.
--
-- Run notes
--   * The role statements are guarded, as a migration may run before the roles exist (CI's clean
--     database). Safe to run a second time.
--   * Down: GRANT EXECUTE ON FUNCTION … TO PUBLIC for the 35 functions; the role grants may stay.

DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND has_function_privilege('public', p.oid, 'EXECUTE')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', fn);
  END LOOP;
END $$;

DO $$
DECLARE
  login text;
BEGIN
  FOREACH login IN ARRAY ARRAY['app_api', 'app_admin_api', 'app_worker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = login) THEN
      EXECUTE format($grant$
        GRANT EXECUTE ON FUNCTION
          admin_audit_row_hash(bytea, jsonb), admin_consume_recovery_code(uuid, bytea, inet),
          admin_issue_recovery_codes(uuid, bytea[]), age_years(date, date), app_current_user_id(),
          app_env(), compute_member_role(uuid, timestamptz), config_int(text, integer),
          content_run_schedule(), content_workflow_tables(), daily_spec_cap(member_role_t),
          has_legal_hold(text, uuid), jsonb_has_secret_keys(jsonb), monthly_partition_retention(text),
          offer_end_expired(), offer_issue_code(uuid), security_incident_ref(bigint),
          site_path(text, text, text), uuid_v7(timestamptz)
        TO %I$grant$, login);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_readonly') THEN
    GRANT EXECUTE ON FUNCTION app_current_user_id(), app_env(), compute_member_role(uuid, timestamptz)
      TO app_readonly;
  END IF;
END $$;

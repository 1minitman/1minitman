-- Database roles (schema v3.4, section 26). Idempotent: safe to run after every migration.
-- Run as the role that owns the schema (the migration role). `pnpm db:roles` does it.
--
-- These are GROUP roles: they hold privileges and cannot log in. Each environment creates its
-- own login users (with its own passwords) as members of exactly one group:
--
--   app_migrator   owns the schema; used only by `pnpm db:migrate` in a release step
--   app_api        member API: read/write rows, subject to row-level security, no DDL
--   app_admin_api  admin API: read/write rows, bypasses RLS (permissions enforced in code + audit)
--   app_worker     background jobs: read/write rows, bypasses RLS
--   app_queue      pg-boss: owns the `pgboss` schema and can touch nothing else
--   app_readonly   analytics: aggregates only, no personal data
--   app_backup     the nightly dump (backups.dump): reads every table, writes nothing. Its login
--                  needs BYPASSRLS too, so pg_dump sees every row (1MM-DB-05 section 13.1)
DO $$
DECLARE
  spec record;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('app_migrator', false), ('app_api', false), ('app_admin_api', true),
      ('app_worker', true), ('app_queue', false), ('app_readonly', false), ('app_backup', true)
    ) AS t(name, bypass_rls)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = spec.name) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN %s', spec.name, CASE WHEN spec.bypass_rls THEN 'BYPASSRLS' ELSE '' END);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- application data (public)
GRANT USAGE ON SCHEMA public TO app_api, app_admin_api, app_worker, app_readonly;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_api, app_admin_api, app_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_api, app_admin_api, app_worker;
-- Tables created by later migrations get the same grants automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_api, app_admin_api, app_worker;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_api, app_admin_api, app_worker;

-- Append-only ledgers: nobody edits or deletes history.
REVOKE UPDATE, DELETE ON admin_audit_log, consent_records, moderation_actions FROM app_api, app_admin_api, app_worker;
REVOKE UPDATE, DELETE ON content_revisions, consent_receipts FROM app_api, app_admin_api, app_worker;
-- Admin / worker only: the member API never sees these.
REVOKE ALL ON admin_recovery_codes, vendor_settings, offer_codes, offer_claims, waitlist_entries FROM app_api;
-- An admin's own test destinations (migration 0033, GAP-MOD11-02).
REVOKE ALL ON admin_test_destinations FROM app_api;
-- The migration ledger belongs to the migration role alone.
REVOKE ALL ON schema_migrations FROM app_api, app_admin_api, app_worker;
-- The biometric template reference is read by the worker alone (TRX-199, P-0382): the two API
-- roles may read every face_templates column but the sealed `vendor_template_ref_enc`. A column
-- grant cannot narrow a table grant, so the table's SELECT is taken back and the other columns are
-- granted by name. This runs after the blanket grant above, so every run takes it back again.
REVOKE SELECT ON face_templates FROM app_api, app_admin_api;
REVOKE SELECT (vendor_template_ref_enc) ON face_templates FROM app_api, app_admin_api;
GRANT SELECT (user_id, vendor, dedupe_fingerprint, consent_record_id, created_at, rotated_at,
              deleted_at, retained_for_ban) ON face_templates TO app_api, app_admin_api;

-- The environment marker (migration 0042, TRX-187): every login reads it, only the migration role
-- writes it, so no app login can change what app_env() reports.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app_environment FROM app_api, app_admin_api, app_worker;

-- Migration 0080 (TRX-253, P-0462): member writes bounded to the columns each member route sets,
-- and admin reads kept off secret columns. Each pairs with a row policy in 0080; a column grant
-- cannot narrow a table grant, so the table privilege is taken back first, after the blanket grant.
-- M1 · Data export requests: the member files one; the worker builds and updates it.
REVOKE INSERT, UPDATE, DELETE ON data_export_requests FROM app_api;
GRANT INSERT (user_id, requested_on, privacy_request_id) ON data_export_requests TO app_api;
-- M5 · Trusted contacts: added waiting for the contact's opt-in; the descriptive fields edited;
-- removal sets removed_at.
REVOKE INSERT, UPDATE, DELETE ON trusted_contacts FROM app_api;
GRANT INSERT (user_id, name, phone, channel, relationship) ON trusted_contacts TO app_api;
GRANT UPDATE (name, relationship, channel, removed_at, updated_at) ON trusted_contacts TO app_api;
-- L6 · Blocks are kept: a member ends one by setting unblocked_at. Inbox items are written by the
-- worker; a member marks them read.
REVOKE UPDATE, DELETE ON blocks FROM app_api;
GRANT UPDATE (unblocked_at, unblock_via) ON blocks TO app_api;
REVOKE INSERT, UPDATE, DELETE ON inbox_items FROM app_api;
GRANT UPDATE (read_at) ON inbox_items TO app_api;
-- M6 · The admin API reads no credential hash, token or payment token reference.
REVOKE SELECT ON password_credentials, refresh_tokens, otp_challenges, push_tokens, payment_methods
  FROM app_admin_api;
GRANT SELECT (user_id, set_at, breach_checked_at, must_change, updated_at)
  ON password_credentials TO app_admin_api;
GRANT SELECT (id, session_id, issued_at, expires_at, used_at, replaced_by) ON refresh_tokens TO app_admin_api;
GRANT SELECT (id, purpose, channel, user_id, destination_hash, destination_hint, new_email, expires_at,
              attempts, max_attempts, sends, last_sent_at, locked_until, consumed_at, provider,
              provider_msg_id, device_id, ip, created_at)
  ON otp_challenges TO app_admin_api;
GRANT SELECT (id, user_id, device_id, provider, platform, os_permission, is_active, last_success_at,
              invalidated_at, created_at, token_last4)
  ON push_tokens TO app_admin_api;
GRANT SELECT (id, user_id, provider, method, card_brand, exp_month, exp_year, is_default, created_at,
              updated_at, removed_at)
  ON payment_methods TO app_admin_api;
-- L3 · The member API takes no numbers from the audit chain sequence.
REVOKE ALL ON SEQUENCE admin_audit_chain_seq FROM app_api;
-- L4 · PostGIS's spatial reference table is read-only to every app role.
DO $$
BEGIN
  IF to_regclass('public.spatial_ref_sys') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON spatial_ref_sys FROM app_api, app_admin_api, app_worker;
  END IF;
END $$;

-- The two DDL actions the worker may perform, through SECURITY DEFINER functions: creating
-- partitions (migration 0006) and dropping expired ones (migration 0008, TRX-055).
GRANT EXECUTE ON FUNCTION ensure_monthly_partitions(text, date, int) TO app_worker;
GRANT EXECUTE ON FUNCTION detach_monthly_partition(text, date) TO app_worker;
-- The onboarding purge (migration 0022, GAP-MOD03-21): deletes an account still in onboarding and
-- keeps its consent records under a pseudonym. The worker cannot change the ledger otherwise.
GRANT EXECUTE ON FUNCTION purge_onboarding_user(uuid) TO app_worker;

-- Migration 0007 revoked EXECUTE from PUBLIC on the functions below; these are the only callers.
-- is_blocked_pair() is called by the profiles_read policy, so every role that reads profiles needs it.
GRANT EXECUTE ON FUNCTION is_blocked_pair(uuid, uuid) TO app_api, app_admin_api, app_worker;
-- has_current_consent() (migration 0054, TRX-208): only the member API's discovery count calls it,
-- for deal-breakers on sensitive sets; no other role needs it.
GRANT EXECUTE ON FUNCTION has_current_consent(uuid, consent_kind_t) TO app_api;
-- The matching functions run as SECURITY DEFINER with an actor guard: the member API calls them
-- with app.user_id set to the acting member; the worker calls them with no member context.
-- The admin API does not call them (no grant).
GRANT EXECUTE ON FUNCTION record_reaction(uuid, uuid, reaction_t, uuid, feed_surface_t) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION undo_reaction(uuid, uuid, text) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION decide_intro(uuid, uuid, intro_decision_t) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION unmatch(uuid, uuid) TO app_api, app_worker;

-- Analytics: aggregates only.
GRANT SELECT ON mv_admin_daily_kpis, mv_revenue_daily, mv_moderation_sla, v_research_summary TO app_readonly;
GRANT SELECT ON mv_admin_daily_kpis_by_country, mv_active_users_daily, store_installs_daily, api_request_ip_rollups TO app_readonly;

-- ---------------------------------------------------------------- backups (read-only, all schemas)
-- pg_dump reads every table, the migration ledger included, in every schema but the queue's
-- (the dump leaves pgboss out). Extension schemas (topology, tiger in the local image) are
-- listed from the catalogue, so a schema added later is covered by the next run of this file.
DO $$
DECLARE
  item record;
BEGIN
  FOR item IN SELECT nspname FROM pg_namespace
              WHERE nspname NOT LIKE 'pg\_%' AND nspname NOT IN ('information_schema', 'pgboss')
  LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_backup', item.nspname);
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO app_backup', item.nspname);
    EXECUTE format('GRANT SELECT ON ALL SEQUENCES IN SCHEMA %I TO app_backup', item.nspname);
  END LOOP;
END $$;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO app_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO app_backup;

-- ---------------------------------------------------------------- job queue (pgboss)
-- pg-boss keeps its tables in its own schema. Its role owns that schema and has no privileges
-- on business tables, so a compromised queue connection cannot read or change member data.
CREATE SCHEMA IF NOT EXISTS pgboss;
-- PostgreSQL 16: handing an object to app_queue needs the current user to be able to SET ROLE to
-- it. A hosted owner (Neon's neondb_owner) is not a superuser: it holds ADMIN on the roles it
-- created, not SET. SET only, never INHERIT, so the migration role gains none of the queue's rights.
GRANT app_queue TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
ALTER SCHEMA pgboss OWNER TO app_queue;
DO $$
DECLARE
  item record;
  stray text;
BEGIN
  -- A queue login that has no `role` setting creates pg-boss objects as itself. A hosted owner
  -- cannot take them over (it is not the owner and does not inherit the login), so stop here with
  -- the one-time fix instead of failing on the first ALTER ... OWNER (first staging run, 4 Dec 2026).
  SELECT string_agg(DISTINCT pg_get_userbyid(o.owner), ', ') INTO stray
  FROM (
    SELECT c.relowner AS owner FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgboss'
    UNION ALL
    SELECT t.typowner FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'pgboss' AND t.typtype = 'e'
    UNION ALL
    SELECT p.proowner FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'pgboss'
  ) o
  WHERE o.owner <> 'app_queue'::regrole AND NOT pg_has_role(current_user, o.owner, 'USAGE');
  IF stray IS NOT NULL THEN
    RAISE EXCEPTION 'pgboss objects are owned by % and cannot be handed to app_queue from here', stray
      USING HINT = 'Connect as that login and run: REASSIGN OWNED BY <login> TO app_queue; '
        'ALTER ROLE <login> SET role = ''app_queue''; (infra/README.md, bootstrap step 4).';
  END IF;
  -- Hand over anything pg-boss created before this file first ran. Objects app_queue already owns
  -- are skipped: ALTER TABLE checks ownership before it looks at the new owner, so a hosted owner
  -- (SET on app_queue, not INHERIT) cannot even repeat the same owner (staging, 4 Dec 2026).
  FOR item IN SELECT c.oid::regclass AS name, c.relkind FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'pgboss' AND c.relkind IN ('r', 'p', 'v')
                AND c.relowner <> 'app_queue'::regrole
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO app_queue',
      CASE item.relkind WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END, item.name);
  END LOOP;
  -- Sequences owned by a column follow their table; only free-standing ones need handing over.
  FOR item IN SELECT c.oid::regclass AS name FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'pgboss' AND c.relkind = 'S'
                AND c.relowner <> 'app_queue'::regrole
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i'))
  LOOP
    EXECUTE format('ALTER SEQUENCE %s OWNER TO app_queue', item.name);
  END LOOP;
  FOR item IN SELECT t.oid::regtype AS name FROM pg_type t
              JOIN pg_namespace n ON n.oid = t.typnamespace
              WHERE n.nspname = 'pgboss' AND t.typtype = 'e'
                AND t.typowner <> 'app_queue'::regrole
  LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO app_queue', item.name);
  END LOOP;
  FOR item IN SELECT p.oid::regprocedure AS name FROM pg_proc p
              JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'pgboss'
                AND p.proowner <> 'app_queue'::regrole
  LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO app_queue', item.name);
  END LOOP;
END $$;

-- MOD-02-API-06 (GAP-MOD02-24, TRX-136): the admin API reads job runs for the Jobs page (A31)
-- and nothing else of the queue. It never sends: run-now and retry are rows in
-- job_run_requests that the worker carries out. pg-boss creates pgboss.job when a worker first
-- starts, so on a new database the table grant lands on the next `pnpm db:roles`. app_queue owns
-- the schema, so the grants are made as app_queue (SET only, granted above).
SET ROLE app_queue;
GRANT USAGE ON SCHEMA pgboss TO app_admin_api;
DO $$
BEGIN
  IF to_regclass('pgboss.job') IS NOT NULL THEN
    GRANT SELECT ON pgboss.job TO app_admin_api;
  END IF;
END $$;
RESET ROLE;

-- L2 (migration 0080, TRX-253) · Every partition carries exactly its parent's table privileges for
-- the app roles: the blanket grant above reaches partitions too, so this runs last, on every run.
-- New partitions get the same from ensure_monthly_partitions(). Only `public`: pg-boss partitions
-- its own tables in `pgboss` (owned by app_queue); the admin API reads the queue only through the
-- SELECT on pgboss.job above, and a partition holds no row its parent does not show.
DO $$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT i.inhrelid::regclass AS part
      FROM pg_inherits i JOIN pg_partitioned_table pt ON pt.partrelid = i.inhparent
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
  LOOP
    PERFORM match_partition_privileges(item.part);
  END LOOP;
END $$;

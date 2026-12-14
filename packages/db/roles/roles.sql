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
-- Evidence (migration 0097, TRX-273, 1MM-DB-05): frozen copies. The member API only adds them, to
-- its own report or appeal (RLS), and reads none back, so it inserts app-made ids without
-- RETURNING; the admin API only reads them (the evidence viewer, audited in code); the worker reads
-- and deletes them (the 12-month purge). Nobody updates one (also refused by a trigger).
REVOKE SELECT, UPDATE, DELETE ON report_evidence, appeal_evidence FROM app_api;
REVOKE INSERT, UPDATE, DELETE ON report_evidence, appeal_evidence FROM app_admin_api;
REVOKE INSERT, UPDATE ON report_evidence, appeal_evidence FROM app_worker;
-- Admin / worker only: the member API never sees these.
REVOKE ALL ON admin_recovery_codes, vendor_settings, offer_codes, offer_claims, waitlist_entries FROM app_api;
-- An admin's own test destinations (migration 0033, GAP-MOD11-02).
REVOKE ALL ON admin_test_destinations FROM app_api;
-- Trust signals are never shown to members (MOD-09 rule 33, migration 0098, TRX-275): the member
-- API only writes them; the admin API and the worker read them.
REVOKE SELECT, UPDATE, DELETE ON trust_signals FROM app_api;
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

-- Member words (TRX-243, P-0442, GAP-MOD08-17): the admin API reads every column of these tables
-- but the member-written text (messages.body, intro_messages.body and transcript,
-- dm_requests.note, conversations.last_message_preview); admin access to member words goes
-- through MOD-09's evidence path. A column grant cannot narrow a table grant, so the table's
-- SELECT is taken back and the other columns are granted by name, as for face_templates (TRX-199).
-- This runs after the blanket grant above, so every run takes it back again. The worker (purge)
-- and backup (dump) roles keep their table grants.
REVOKE SELECT ON messages, intro_messages, dm_requests, conversations FROM app_admin_api;
REVOKE SELECT (body) ON messages FROM app_admin_api;
REVOKE SELECT (body, transcript) ON intro_messages FROM app_admin_api;
REVOKE SELECT (note) ON dm_requests FROM app_admin_api;
REVOKE SELECT (last_message_preview) ON conversations FROM app_admin_api;
GRANT SELECT (conversation_id, id, created_at, sender_id, kind, reply_to_id, effect_key, meetup_id,
              safety_flags, safety_verdict, edited_at, deleted_at) ON messages TO app_admin_api;
GRANT SELECT (id, intro_session_id, sender_id, kind, media_id, duration_ms, safety_verdict, kept,
              delete_after, created_at) ON intro_messages TO app_admin_api;
GRANT SELECT (id, conversation_id, sender_id, recipient_id, kind, group_id, status, is_cross_border,
              spam_score, created_at, responded_at, expires_at, replied_prompt_answer_id)
  ON dm_requests TO app_admin_api;
GRANT SELECT (id, kind, user_a, user_b, match_id, intro_session_id, state, opened_via,
              last_message_at, last_sender_id, message_count, money_warning_shown_at, closed_at,
              closed_reason, created_at, updated_at) ON conversations TO app_admin_api;
-- A messages partition is reached through the parent only, where the row policies and the column
-- grants above apply (migration 0071): the blanket grant above reaches every partition, so the
-- direct grants of app_api and app_admin_api are taken off each one again here.
-- ensure_monthly_partitions() does the same for each partition it creates.
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.messages'::regclass
  LOOP
    PERFORM restrict_partition_privileges('messages', p.relname);
  END LOOP;
END $$;
-- What a member may change on their own rows (migration 0071, TRX-243; the row policies
-- cp_member_update and messages_sender_update pick the row): on a participant row, their read
-- position, unread count, mute, archive and read-receipt choice; on a message they sent, its
-- body and deleted_at (the soft delete). Slot, read-only, hidden and safety columns are set by
-- definer functions and the worker; hidden_at is set by the block and unmatch flows and
-- messages.edited_at has no member action (MOD-08 plan §3.2), so neither is granted (migration
-- 0074, TRX-250). Same pattern: table UPDATE taken back, columns granted by name.
REVOKE UPDATE ON conversation_participants, messages FROM app_api;
GRANT UPDATE (last_read_message_id, last_read_at, unread_count, muted_until, archived_at,
              send_read_receipts) ON conversation_participants TO app_api;
GRANT UPDATE (body, deleted_at) ON messages TO app_api;
-- What a member writes on insert (migration 0074, TRX-250; the row policies messages_send,
-- intro_messages_send and dm_requests_send pick the row): the member-chosen columns only. Server
-- columns take their defaults (created_at, safety_flags, safety_verdict, status, spam_score,
-- is_cross_border, expires_at, delete_after, kept) or are set by definer functions and the worker
-- (transcript, edited_at, deleted_at, responded_at). Messages are inserted through the parent, so
-- the parent's column grant is the one checked. A column named in an INSERT needs the grant even
-- when its value is DEFAULT, so the member API names its columns. A table-wide REVOKE takes the
-- column grants with it, so each run starts from the names below.
REVOKE INSERT ON messages, intro_messages, dm_requests FROM app_api;
GRANT INSERT (conversation_id, id, sender_id, kind, body, reply_to_id, effect_key, meetup_id)
  ON messages TO app_api;
GRANT INSERT (id, intro_session_id, sender_id, kind, body, media_id, duration_ms) ON intro_messages TO app_api;
-- dm_requests: no member insert at all since migration 0089 (P-0452): a request and its
-- conversation are written only by send_direct_spec(), whose checks a direct insert would skip.
-- The environment marker (migration 0042, TRX-187): every login reads it, only the migration role
-- writes it, so no app login can change what app_env() reports.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app_environment FROM app_api, app_admin_api, app_worker;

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
-- MOD-08-API-03 (P-0446, TRX-247, migration 0079): opening the intro, from the member API only.
GRANT EXECUTE ON FUNCTION open_intro(uuid, uuid, boolean) TO app_api;
GRANT EXECUTE ON FUNCTION unmatch(uuid, uuid) TO app_api, app_worker;
-- read_watermark() (migration 0082, TRX-255): only the member API's thread read calls it.
GRANT EXECUTE ON FUNCTION read_watermark(uuid) TO app_api;
-- send_message() and record_message_failure() (migration 0084, TRX-257): the member API's chat send.
GRANT EXECUTE ON FUNCTION send_message(uuid, uuid, uuid, message_kind_t, text, uuid, text, uuid[], safety_verdict_t, text[], int) TO app_api;
GRANT EXECUTE ON FUNCTION record_message_failure(uuid, uuid, uuid, send_failure_t, uuid[], bytea) TO app_api;
-- acquire_conversation_slot() (migration 0084): send_message() calls it; the member API's intro skip, decide and request accept will too.
GRANT EXECUTE ON FUNCTION acquire_conversation_slot(uuid, uuid, int) TO app_api;
-- Direct Specs and their answers (migration 0089, P-0452, TRX-264): the only writers of dm_requests'
-- server-set columns and of a request's conversation.
GRANT EXECUTE ON FUNCTION send_direct_spec(uuid, uuid, text, uuid, real, boolean, int, int, int) TO app_api;
GRANT EXECUTE ON FUNCTION accept_dm_request(uuid, uuid, int) TO app_api;
GRANT EXECUTE ON FUNCTION decline_dm_request(uuid, uuid) TO app_api;
-- MOD-08-API-09 (P-0453, TRX-266, migration 0091): the one close path. close_conversation() and
-- unhide_conversation() for MOD-09's block and the worker's deferred close; close_conversation_core()
-- has no grant (only the definers call it).
GRANT EXECUTE ON FUNCTION close_conversation(uuid, text, uuid) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION unhide_conversation(uuid, uuid) TO app_api, app_worker;
-- MOD-09-API-03 (P-0484, TRX-277, migration 0099): blocks. block_member(), unblock_member() and
-- list_my_blocks() for the member API; finalize_block() for the worker's deferred close only (a
-- member reaches it through unblock_member(), which runs as definer).
GRANT EXECUTE ON FUNCTION block_member(uuid, uuid, text, int) TO app_api;
GRANT EXECUTE ON FUNCTION unblock_member(uuid, uuid, int) TO app_api;
GRANT EXECUTE ON FUNCTION list_my_blocks(uuid, timestamptz, uuid, int) TO app_api;
GRANT EXECUTE ON FUNCTION finalize_block(uuid) TO app_worker;
-- MOD-09-API-04 (P-0486, TRX-278, migration 0100): a report's chat evidence and a reported
-- message's sender, for the member API only, for the caller's own report.
GRANT EXECUTE ON FUNCTION freeze_report_messages(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION report_message_sender(uuid, uuid) TO app_api;
-- The intro message write path (migration 0074, TRX-250), same actor guard.
GRANT EXECUTE ON FUNCTION send_intro_message(uuid, uuid, prompt_answer_kind_t, text, uuid, int, safety_verdict_t)
  TO app_api, app_worker;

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

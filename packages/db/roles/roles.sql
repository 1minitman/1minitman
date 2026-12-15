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
-- The invoice counter is one row, read and incremented, never added or removed (MOD-10-DB-01,
-- P-0504, migration 0113; TRX-080).
REVOKE INSERT, DELETE, TRUNCATE ON invoice_counter FROM app_api, app_admin_api, app_worker;
-- MOD-10 rule 4 (P-0507, migration 0115): grants and role history are written only by the
-- entitlement service's definer functions (grant_entitlement, revoke_entitlement,
-- refresh_member_role, withdraw_verification); the logins still read them. The matrix version is
-- raised only by its trigger on role_entitlements.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON entitlement_grants, role_history FROM app_api, app_admin_api, app_worker;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON entitlement_matrix_version FROM app_api, app_admin_api, app_worker;
-- MOD-10-API-10c (P-0528, migration 0131): the A21 matrix executor claims its approval here.
GRANT EXECUTE ON FUNCTION claim_matrix_approval(uuid) TO app_admin_api;
-- The biometric template reference is read by the worker alone (TRX-199, P-0382): the two API
-- roles may read every face_templates column but the sealed `vendor_template_ref_enc`. A column
-- grant cannot narrow a table grant, so the table's SELECT is taken back and the other columns are
-- granted by name. This runs after the blanket grant above, so every run takes it back again.
-- The member API does not read `dedupe_fingerprint` either (migration 0077, TRX-252): the
-- de-duplication runs in the worker. Its writes are PM4's withdrawal alone, which marks the row
-- deleted (`deleted_at`); creating, rotating and deleting a template are the worker's. The row
-- policies of 0077 confine both to the member's own row.
REVOKE SELECT ON face_templates FROM app_api, app_admin_api;
REVOKE SELECT (vendor_template_ref_enc) ON face_templates FROM app_api, app_admin_api;
REVOKE SELECT (dedupe_fingerprint) ON face_templates FROM app_api;
GRANT SELECT (user_id, vendor, dedupe_fingerprint, consent_record_id, created_at, rotated_at,
              deleted_at, retained_for_ban, vendor_deleted_at) ON face_templates TO app_admin_api;
GRANT SELECT (user_id, vendor, consent_record_id, created_at, rotated_at, deleted_at,
              retained_for_ban, vendor_deleted_at) ON face_templates TO app_api;
REVOKE INSERT, UPDATE, DELETE ON face_templates FROM app_api;
GRANT UPDATE (deleted_at) ON face_templates TO app_api;
-- What a member may write on the MOD-04 profile-detail and MOD-06 verification tables (migration
-- 0077, TRX-252; its row policies pick the member's own rows). Same pattern as above: the table
-- privilege is taken back and the columns the member stores write are granted by name. Review,
-- processing and decision columns are written by the worker and the console (BYPASSRLS roles,
-- table grants unchanged). Commands no member store performs are taken back whole.
REVOKE INSERT, UPDATE, DELETE ON media_assets FROM app_api;
GRANT INSERT (id, user_id, kind, storage_key, mime_type, bytes, sha256) ON media_assets TO app_api;
GRANT UPDATE (mime_type, bytes, status, face_match, deleted_at, purge_after) ON media_assets TO app_api;
REVOKE UPDATE ON profile_media, profile_answers, profile_languages, profile_vibes FROM app_api;
REVOKE INSERT, UPDATE, DELETE ON prompt_answers FROM app_api;
GRANT INSERT (user_id, prompt_id, position, kind, text_answer, media_id, voice_duration_ms)
  ON prompt_answers TO app_api;
GRANT UPDATE (prompt_id, kind, text_answer, media_id, voice_duration_ms, transcript,
              moderation_status, moderation_labels, removed_at, removed_by_kind, undo_until)
  ON prompt_answers TO app_api;
REVOKE DELETE ON partner_preferences FROM app_api;
REVOKE UPDATE, DELETE ON nickname_history FROM app_api;
REVOKE INSERT, UPDATE, DELETE ON badge_applications FROM app_api;
GRANT INSERT (user_id, trigger_surface) ON badge_applications TO app_api;
GRANT UPDATE (status, steps_done, current_step, submitted_at, payment_transaction_id, sla_due_at,
              reminder_sent_at, updated_at) ON badge_applications TO app_api;
REVOKE UPDATE, DELETE ON liveness_sessions FROM app_api;
GRANT UPDATE (status, completed_at, sent_to_manual_review) ON liveness_sessions TO app_api;
REVOKE UPDATE, DELETE ON verification_records FROM app_api;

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
GRANT INSERT (id, conversation_id, sender_id, recipient_id, kind, note, group_id, replied_prompt_answer_id)
  ON dm_requests TO app_api;
-- The environment marker (migration 0042, TRX-187): every login reads it, only the migration role
-- writes it, so no app login can change what app_env() reports.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app_environment FROM app_api, app_admin_api, app_worker;

-- Member identity and profile bounds (P-0459, TRX-251; access review P-0443 H5 and H2). A column
-- grant cannot narrow a table grant, so each table privilege is taken back and the columns the
-- member API uses are granted by name; a column added later is granted to nobody until it is
-- listed here. This runs after the blanket grant above, so every run takes it back again.
--   users: no `email` for app_api (read it through member_id_by_email / member_email, migration
--   0076); no write to status, role, plan or is_verified (onboarding ends through
--   complete_onboarding).
REVOKE SELECT, INSERT, UPDATE ON users FROM app_api;
GRANT SELECT (id, email_verified_at, first_name, last_name, status, role, plan, is_verified,
              verified_at, signup_path, onboarding_step, onboarding_completed_at, onboarding_draft,
              locale, country, signup_country_hint, last_active_at, deletion_scheduled_for,
              deleted_at, role_recomputed_at, created_at, updated_at) ON users TO app_api;
GRANT INSERT (id, email, email_verified_at, first_name, last_name, status, onboarding_step,
              signup_path, locale) ON users TO app_api;
GRANT UPDATE (first_name, last_name, onboarding_draft, onboarding_step, locale, email_verified_at,
              updated_at) ON users TO app_api;
--   profiles: no write to is_hidden or hidden_reason (moderation and trust and safety, on the admin
--   and worker logins), birth_date once created, incognito, show_distance, profile_strength
--   (set_profile_strength, 0076) or premium_sections_done. spotlight_opt_out is the member's own
--   MF6 switch.
REVOKE INSERT, UPDATE ON profiles FROM app_api;
GRANT UPDATE (nickname, nickname_is_default, nickname_changed_at, gender, interested_in, intention,
              bio, height_cm, relationship_history, job_title, employer, show_employer, industry_id,
              location, location_source, location_precise_ok, city_id, city_name, country,
              timezone, location_updated_at, presence_pref, status_note, status_note_expires_at,
              spotlight_opt_out, version, updated_at) ON profiles TO app_api;
GRANT INSERT (user_id, nickname, nickname_is_default, birth_date, birth_date_locked_at, gender,
              interested_in, intention) ON profiles TO app_api;

-- Admin credentials and the audit chain are not the member API's (P-0459; P-0443 H7,
-- GAP-DB05-07). The partitions of admin_audit_log carry their own grants from the blanket grant,
-- so each existing one is taken back too; a partition made later is covered when this file runs
-- again (the partition hygiene of P-0443 L2 is its own task).
REVOKE ALL ON admin_users, admin_sessions, admin_mfa_factors, admin_trusted_devices,
              admin_login_attempts, admin_security_alerts, admin_user_roles, admin_roles,
              admin_role_permissions, admin_permissions, admin_approvals, admin_exports,
              admin_macros, admin_saved_views, admin_notifications, admin_audit_chain_runs
  FROM app_api;
-- (`pending_actions` is the member's own resume state, B0's gates, MOD-06: it stays with app_api.)
REVOKE INSERT ON admin_audit_log FROM app_api;
REVOKE SELECT ON v_admin_effective_permissions, v_admin_mfa_gaps, v_role_drift, v_offer_pool_stock
  FROM app_api;
REVOKE USAGE, SELECT, UPDATE ON SEQUENCE admin_audit_chain_seq FROM app_api;
DO $$
DECLARE part regclass;
BEGIN
  FOR part IN SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = 'admin_audit_log'::regclass LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON %s FROM app_api', part);
  END LOOP;
END $$;

-- The two DDL actions the worker may perform, through SECURITY DEFINER functions: creating
-- partitions (migration 0006) and dropping expired ones (migration 0008, TRX-055).
GRANT EXECUTE ON FUNCTION ensure_monthly_partitions(text, date, int) TO app_worker;
GRANT EXECUTE ON FUNCTION detach_monthly_partition(text, date) TO app_worker;
-- The onboarding purge (migration 0022, GAP-MOD03-21): deletes an account still in onboarding and
-- keeps its consent records under a pseudonym. The worker cannot change the ledger otherwise.
GRANT EXECUTE ON FUNCTION purge_onboarding_user(uuid) TO app_worker;
-- The international tab's opening-soon count (0066, MOD-07 rule 17): a count, never the rows.
GRANT EXECUTE ON FUNCTION waitlist_count_outside(iso_country) TO app_api;
-- mark_likes_seen() (migration 0068, TRX-246): only the member API's likes list calls it.
GRANT EXECUTE ON FUNCTION mark_likes_seen(uuid[]) TO app_api;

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
-- The intro message write path (migration 0074, TRX-250), same actor guard.
GRANT EXECUTE ON FUNCTION send_intro_message(uuid, uuid, prompt_answer_kind_t, text, uuid, int, safety_verdict_t)
  TO app_api, app_worker;
-- Migration 0075 (TRX-249): the match read's seen flag (member API only), and the quota spend,
-- which runs as definer with the same actor guard (member API and worker).
GRANT EXECUTE ON FUNCTION mark_match_seen(uuid) TO app_api;
-- Migration 0124 (P-0516, TRX-307): whether a member's own web plan can be acted on at
-- Flutterwave, for the member API only, which reads no vendor reference (TRX-298).
GRANT EXECUTE ON FUNCTION flutterwave_subscription_actionable(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION spend_spec_view(uuid, date) TO app_api, app_worker;
-- feed_impressions partitions are reached through the parent only (0075): the table-wide grant at
-- the top of this file gave them back, so take them off again on every run.
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.feed_impressions'::regclass
  LOOP
    PERFORM restrict_partition_privileges('feed_impressions', p.relname);
  END LOOP;
END $$;
-- The identity and profile paths the member API keeps (migration 0076, P-0459).
GRANT EXECUTE ON FUNCTION member_id_by_email(citext) TO app_api;
GRANT EXECUTE ON FUNCTION member_email(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION complete_onboarding(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION set_profile_strength(uuid, smallint) TO app_api, app_admin_api, app_worker;
GRANT EXECUTE ON FUNCTION withdraw_verification(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION refresh_member_role(uuid, text, actor_kind_t, uuid) TO app_api, app_admin_api, app_worker;
-- Migration 0077 (TRX-252): member_profile_shown() is called by the cross-member read policies
-- (runs with the caller's rights); dealbreaker_match_count() is the pool count's one way to the
-- consent-gated answers (definer, with the 0007 actor guard). Only the member API runs either.
GRANT EXECUTE ON FUNCTION member_profile_shown(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION dealbreaker_match_count(uuid, uuid[]) TO app_api;
-- nickname_is_held() answers the nickname change's held check (definer, 0007 actor guard).
GRANT EXECUTE ON FUNCTION nickname_is_held(text) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION grant_entitlement(uuid, grant_source_t, uuid, plan_t, timestamptz, timestamptz, text, actor_kind_t, uuid) TO app_api, app_admin_api, app_worker;
GRANT EXECUTE ON FUNCTION revoke_entitlement(uuid, text, actor_kind_t, uuid) TO app_api, app_admin_api, app_worker;
-- MOD-10-API-05a (P-0510, migration 0118; GAP-MOD10-33): the member API reads its own billing rows
-- (row-level security), writes none of them (no write grant, and no write policy behind it), and
-- reads none of the vendor references, identity hashes, fees, devices, IP countries or webhook
-- payloads on them; `billing_customers` not at all. The PDF key of the
-- member's own invoice comes through invoice_pdf_key().
REVOKE SELECT ON subscriptions, subscription_events, transactions, invoices, payment_methods, trials FROM app_api;
REVOKE INSERT, UPDATE, DELETE ON subscriptions, subscription_events, transactions, invoices, payment_methods, trials FROM app_api;
REVOKE ALL ON billing_customers FROM app_api;
GRANT SELECT (id, user_id, plan_code, price_id, provider, environment, status, current_period_start,
              current_period_end, trial_start, trial_end, cancel_at_period_end, cancelled_at,
              cancel_reason, cancel_reasons, grace_ends_at, scheduled_plan_code, scheduled_change_at,
              paused_at, paused_reason, lapsed_at, latest_event_at, created_at, updated_at)
  ON subscriptions TO app_api;
GRANT SELECT (id, subscription_id, event, from_plan, to_plan, occurred_at, created_at)
  ON subscription_events TO app_api;
GRANT SELECT (id, user_id, subscription_id, product_id, price_id, provider, idempotency_key, kind, status,
              amount_usd_cents, proration_credit_usd_cents, tax_usd_cents, charged_amount_minor,
              charged_currency, settlement_asset, crypto_network, payment_method, card_brand, card_last4,
              three_ds_required, three_ds_result, failure_code, occurred_at, created_at, environment,
              terms_document_id, refund_policy_document_id)
  ON transactions TO app_api;
GRANT SELECT (id, user_id, transaction_id, number, seller_name, seller_reg_no, seller_address,
              line_description, subtotal_usd_cents, credit_usd_cents, total_usd_cents, billed_via, issued_at)
  ON invoices TO app_api;
GRANT SELECT (id, user_id, provider, method, card_brand, card_last4, exp_month, exp_year, is_default,
              created_at, updated_at, removed_at)
  ON payment_methods TO app_api;
GRANT SELECT (id, user_id, plan_code, provider, subscription_id, started_at, ends_at, reminder_sent_at,
              converted_at, cancelled_at)
  ON trials TO app_api;
GRANT EXECUTE ON FUNCTION invoice_pdf_key(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION record_sandbox_badge_purchase(uuid, uuid) TO app_api;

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

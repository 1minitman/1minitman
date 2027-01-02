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
-- P-1042 (TRX-818, migration 0306): the audit chain's run log is the worker's to write
-- (audit.verify_chain); the admin API reads it and stamps `incident_id` when an incident links a
-- run (MOD-17 rule 14).
REVOKE INSERT, UPDATE, DELETE ON admin_audit_chain_runs FROM app_admin_api;
GRANT UPDATE (incident_id) ON admin_audit_chain_runs TO app_admin_api;
REVOKE UPDATE, DELETE ON content_revisions, consent_receipts FROM app_api, app_admin_api, app_worker;
-- Evidence (migration 0097, TRX-273, 1MM-DB-05): frozen copies. The member API only adds them, to
-- its own report or appeal (RLS), and reads none back, so it inserts app-made ids without
-- RETURNING; the admin API only reads them (the evidence viewer, audited in code); the worker reads
-- and deletes them (the 12-month purge). Nobody updates one (also refused by a trigger).
REVOKE SELECT, UPDATE, DELETE ON report_evidence, appeal_evidence FROM app_api;
REVOKE INSERT, UPDATE, DELETE ON report_evidence, appeal_evidence FROM app_admin_api;
REVOKE INSERT, UPDATE ON report_evidence, appeal_evidence FROM app_worker;
-- P-1063 (migration 0316, TRX-839; GAP-MOD09-101): the worker records each row's frozen copy
-- (`evidence.freeze`), those four columns only; a trigger allows that change once.
GRANT UPDATE (frozen_key, frozen_mime, frozen_at, frozen_state)
  ON report_evidence, appeal_evidence TO app_worker;
-- Abuse rule hits (migration 0214, TRX-460): the APIs and the worker add them and read them; only
-- the worker updates one, and only erasure's detach (`user_id`) and `abuse.auto_restrict`'s stamp.
-- A table REVOKE also takes back column grants of earlier runs.
REVOKE UPDATE ON abuse_rule_hits FROM app_api, app_admin_api, app_worker;
GRANT UPDATE (user_id, restriction_handled_at, restriction_id) ON abuse_rule_hits TO app_worker;
-- Admin / worker only: the member API never sees these.
REVOKE ALL ON admin_recovery_codes, vendor_settings, offer_codes, offer_claims, waitlist_entries FROM app_api;
-- CMS and public website (migration 0155, TRX-341, GAP-MOD15-18): written by the admin API, read
-- by it and the worker; the member and public API reads none of it (the website's content comes
-- through the content export), so it gets nothing, the drafts queue view included, but SELECT on
-- content_revisions, which row-level security limits to the publish snapshots of the public
-- entity types (policy content_revisions_public_read, migration 0155; MOD-14's help reads).
REVOKE ALL ON site_pages, site_page_sections, site_blocks, media_library, redirects,
  content_revisions, cms_publish_runs, faqs, stories, story_consents, careers_jobs,
  job_applications, investor_documents, investor_document_grants, press_items,
  journal_articles, journal_categories, journal_authors, waitlist_entries,
  web_redirects_daily, v_content_queue
FROM app_api;
GRANT SELECT ON content_revisions TO app_api;
-- Its row-level policy names app_api, so on a fresh cluster (migrations before roles) it is made
-- here; where it exists, the migrations own its clause (a later public route widens the entity
-- types), so a roles run never replaces it. Migration 0155 makes it where the role already exists.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = current_schema() AND tablename = 'content_revisions'
       AND policyname = 'content_revisions_public_read'
  ) THEN
    CREATE POLICY content_revisions_public_read ON content_revisions FOR SELECT TO app_api
      USING (kind = 'publish' AND status = 'published' AND entity_type IN ('help_articles'));
    COMMENT ON POLICY content_revisions_public_read ON content_revisions IS
      'The member and public API reads publish snapshots of published items whose publication is public, by entity type: help_articles (MOD-14 member help, #530). Each later public route adds its type in its own migration. TRX-341, migration 0155.';
  END IF;
END $$;
-- Storage objects to delete after their row's transaction (migration 0373, P-1394, TRX-1169): the
-- admin API records them and clears the ones it deleted at once; the worker retries the rest. The
-- member API reaches nothing (RLS forced, no policy; and no grant).
REVOKE ALL ON media_object_deletions FROM app_api, app_admin_api, app_worker;
GRANT SELECT, INSERT, DELETE ON media_object_deletions TO app_admin_api;
-- P-1393 (0375): the worker's purges list their own objects after the row goes.
GRANT SELECT, INSERT, UPDATE, DELETE ON media_object_deletions TO app_worker;
-- An admin's own test destinations (migration 0033, GAP-MOD11-02).
REVOKE ALL ON admin_test_destinations FROM app_api;
-- Member e-mail unsubscribe links (migration 0192, P-0560): token hashes are reached only through
-- issue_email_unsubscribe_token, email_unsubscribe_target and suppress_marketing_email.
REVOKE ALL ON email_unsubscribe_tokens FROM app_api, app_admin_api, app_worker;
-- The worker (BYPASSRLS, so it sees every row) reads it for its purge checks and deletes expired
-- links in `retention.purge` (P-0612); it still issues links only through the definer. Removing a
-- member needs no grant: the ON DELETE CASCADE runs as the table's owner.
GRANT SELECT, DELETE ON email_unsubscribe_tokens TO app_worker;
-- Waitlist unsubscribe links (migration 0342, P-1178): the same shape. Hashes are reached only
-- through issue_waitlist_unsubscribe_token and waitlist_unsubscribe; the worker reads them and
-- deletes expired links in `retention.purge`.
REVOKE ALL ON waitlist_unsubscribe_tokens FROM app_api, app_admin_api, app_worker;
GRANT SELECT, DELETE ON waitlist_unsubscribe_tokens TO app_worker;
-- Pending rejoins (same migration): reached only through waitlist_join and waitlist_confirm; the
-- worker removes expired ones in `retention.purge`.
REVOKE ALL ON waitlist_rejoins FROM app_api, app_admin_api, app_worker;
GRANT SELECT, DELETE ON waitlist_rejoins TO app_worker;
-- Resend bounce and complaint suppressions (migration 0362, P-1354): the worker writes them only
-- through record_email_suppression(); it keeps SELECT for the send-time check and the broadcast plan.
REVOKE INSERT ON email_suppressions FROM app_worker;
-- P-1359 (migration 0363, TRX-1134): the worker never updates a row, and the admin API adds none
-- (no manual-add endpoint, GAP-MOD11-24).
REVOKE UPDATE ON email_suppressions FROM app_worker;
REVOKE INSERT ON email_suppressions FROM app_admin_api;
-- Kept from the blanket grant: app_worker's DELETE (coordinator, 31 Dec 2026; only test cleanup
-- uses it today), and app_admin_api's UPDATE, which the A26 removal's SELECT ... FOR UPDATE row
-- lock needs (delivery-logs.ts); the admin API reads and deletes rows.
-- Trust signals are never shown to members (MOD-09 rule 33, migration 0098, TRX-275): the member
-- API only writes them; the admin API and the worker read them.
REVOKE SELECT, UPDATE, DELETE ON trust_signals FROM app_api;
-- MOD-09-API-09 (P-0498, 0107): the A17 rule list view is the admin console's to read, nobody's to
-- write through; the member API and the worker do not read it.
REVOKE ALL ON v_abuse_rules_admin FROM app_api, app_worker;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON v_abuse_rules_admin FROM app_admin_api;
-- The migration ledger belongs to the migration role alone.
REVOKE ALL ON schema_migrations FROM app_api, app_admin_api, app_worker;
-- P-1087 (TRX-863; migration 0323): the member API's readiness asks, through this definer only,
-- whether the newest migration its code knows is applied.
GRANT EXECUTE ON FUNCTION migration_applied(text) TO app_api;
-- Remote config (migration 0095, TRX-271, GAP-DB05-08): keys come from migrations; only the
-- console changes a value, through the approval path; the member API and the worker read the
-- columns they use. A table REVOKE also takes back column grants of earlier runs.
REVOKE ALL ON remote_config FROM app_api, app_admin_api, app_worker;
GRANT SELECT (key, value, value_type, is_public) ON remote_config TO app_api;
GRANT SELECT (key, value) ON remote_config TO app_worker;
GRANT SELECT ON remote_config TO app_admin_api;
GRANT UPDATE (value, version, approval_id, updated_by) ON remote_config TO app_admin_api;

-- The invoice counter is one row, read and incremented, never added or removed (MOD-10-DB-01,
-- P-0504, migration 0113; TRX-080).
REVOKE INSERT, DELETE, TRUNCATE ON invoice_counter FROM app_api, app_admin_api, app_worker;
-- MOD-10 rule 4 (P-0507, migration 0115): grants and role history are written only by the
-- entitlement service's definer functions (grant_entitlement, revoke_entitlement,
-- refresh_member_role, withdraw_verification); the logins still read them. The matrix version is
-- raised only by its trigger on role_entitlements.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON entitlement_grants, role_history FROM app_api, app_admin_api, app_worker;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON entitlement_matrix_version FROM app_api, app_admin_api, app_worker;
-- MOD-10-API-10c (P-0528, migration 0187): the A21 matrix executor claims its approval here.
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
GRANT INSERT (id, user_id, kind, storage_key, mime_type, bytes, sha256, upgrade_plan) ON media_assets TO app_api;
GRANT UPDATE (mime_type, bytes, status, face_match, deleted_at, purge_after) ON media_assets TO app_api;
REVOKE UPDATE ON profile_media, profile_answers, profile_languages, profile_vibes FROM app_api;
-- profile_media is written by the member only through the definer functions of migration 0086
-- (TRX-259), which keep each slot's hide: no direct INSERT or DELETE either.
REVOKE INSERT, DELETE ON profile_media FROM app_api;
-- A removed slot's plan hide (migration 0096, TRX-272): written only by the slot definers; the
-- worker may read and purge it.
REVOKE ALL ON profile_media_removed_hides FROM app_api, app_admin_api, app_worker;
GRANT SELECT, DELETE ON profile_media_removed_hides TO app_worker;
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
-- sla_due_at is computed at submit by badge_applications_member_bounds() (migration 0088,
-- TRX-263). The face check's result and the verification records are written only through the
-- 0088 definers below; a member inserts only a new pending face-check session. A table REVOKE
-- also takes back the column grants of earlier runs.
GRANT UPDATE (status, steps_done, current_step, submitted_at, payment_transaction_id, reminder_sent_at,
              updated_at) ON badge_applications TO app_api;
-- P-1362 (migration 0364, TRX-1137): the sealed FaceId of a passed face check, and a FaceId never
-- recorded (orphan_face_id), are read by the worker alone, as face_templates' reference (TRX-199).
-- The two API roles read every other column; the table's SELECT is taken back and the columns
-- granted by name, as for face_templates above.
REVOKE SELECT ON liveness_sessions FROM app_api, app_admin_api;
REVOKE SELECT (vendor_face_ref_enc, orphan_face_id) ON liveness_sessions FROM app_api, app_admin_api;
GRANT SELECT (id, user_id, vendor, vendor_session_id, attempt_no, status, sent_to_manual_review,
              video_deleted_at, created_at, completed_at, badge_application_id, face_index_failed_at,
              face_index_claimed_at)
  ON liveness_sessions TO app_api, app_admin_api;
REVOKE INSERT, UPDATE, DELETE ON liveness_sessions FROM app_api;
GRANT INSERT (user_id, vendor, vendor_session_id, attempt_no, badge_application_id)
  ON liveness_sessions TO app_api;
REVOKE INSERT, UPDATE, DELETE ON verification_records FROM app_api;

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
              safety_flags, safety_verdict, edited_at, deleted_at, media_released_at)
  ON messages TO app_admin_api;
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
-- Migration 0135 (TRX-316, P-0531): the Groups row policies call two helpers that answer for the
-- calling member only; only the member API needs them (the other roles bypass row security).
GRANT EXECUTE ON FUNCTION group_member_status(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION is_group_manager(uuid) TO app_api;
-- Migration 0137 (TRX-321): one page of GET /v1/groups, for the calling member only.
GRANT EXECUTE ON FUNCTION list_groups(uuid, text, text, text, text, uuid, int) TO app_api;
-- P-1415 (TRX-1190): the activity inbox shows a row's actor only while member_listed() (0302,
-- P-1031) holds. An invoker function: as the member, profiles_read applies inside it too.
GRANT EXECUTE ON FUNCTION member_listed(uuid) TO app_api;
-- Migration 0144 (TRX-330): the one write path of a new group, for the calling member only.
GRANT EXECUTE ON FUNCTION create_group(uuid, text, text, text, text, group_join_rule_t,
                                       group_post_rule_t, text[]) TO app_api;
-- Migration 0146 (TRX-332): the membership write paths, for the calling member or manager only.
GRANT EXECUTE ON FUNCTION join_group(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION leave_group(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION decide_join_request(uuid, uuid, uuid, boolean) TO app_api;
GRANT EXECUTE ON FUNCTION remove_member(uuid, uuid, uuid) TO app_api;
-- Migration 0149 (TRX-335): the invite paths and the member reads, for the calling member only.
GRANT EXECUTE ON FUNCTION send_group_invites(uuid, uuid, uuid[]) TO app_api;
GRANT EXECUTE ON FUNCTION accept_group_invite(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION decline_group_invite(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION list_my_group_invites(uuid, timestamptz, uuid, int) TO app_api;
GRANT EXECUTE ON FUNCTION list_invite_candidates(uuid, text, text, uuid, int) TO app_api;
GRANT EXECUTE ON FUNCTION list_group_members(uuid, uuid, group_member_status_t, int, timestamptz,
                                             uuid, int) TO app_api;
-- What a member may change on their own membership row (row policy group_members_own_update picks
-- the row): mute and the read position. Everything else on the row goes through the MOD-12 definers.
REVOKE UPDATE ON group_members FROM app_api;
GRANT UPDATE (muted, last_read_at) ON group_members TO app_api;
-- Migration 0158 (TRX-345): the group message paths, for the calling member only.
GRANT EXECUTE ON FUNCTION send_group_message(uuid, uuid, uuid, text, uuid, text[]) TO app_api;
GRANT EXECUTE ON FUNCTION list_group_messages(uuid, uuid, timestamptz, uuid, int) TO app_api;
GRANT EXECUTE ON FUNCTION delete_group_message(uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION mark_group_read(uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION set_group_reaction(uuid, uuid, uuid, text) TO app_api;
GRANT EXECUTE ON FUNCTION remove_group_reaction(uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION group_message_audience(uuid, uuid, uuid) TO app_api;
-- Migration 0240 (TRX-608, P-0834): each audience member's own group.message.reaction counts.
GRANT EXECUTE ON FUNCTION group_reaction_frames(uuid, uuid, uuid) TO app_api;
-- Migration 0171 (TRX-361): the group system card, for the calling member only (MOD-13's create).
GRANT EXECUTE ON FUNCTION post_group_system_message(uuid, uuid, uuid, boolean) TO app_api;
-- Migration 0175 (TRX-365): the owner and admin controls, for the calling member only.
GRANT EXECUTE ON FUNCTION update_group(uuid, uuid, text, jsonb) TO app_api;
GRANT EXECUTE ON FUNCTION delete_group(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION set_group_member_role(uuid, uuid, uuid, group_role_t) TO app_api;
GRANT EXECUTE ON FUNCTION transfer_group(uuid, uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION set_group_message_pinned(uuid, uuid, uuid, boolean) TO app_api;
GRANT EXECUTE ON FUNCTION list_group_pinned(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION group_update_audience(uuid, uuid) TO app_api;
-- A member changes only the emoji of their own reaction (group_message_reactions_own_change). The
-- member API writes reactions through set_group_reaction() and remove_group_reaction() (0158),
-- which hold the emoji to groups.reaction_set (GAP-MOD12-36).
REVOKE UPDATE ON group_message_reactions FROM app_api;
GRANT UPDATE (emoji) ON group_message_reactions TO app_api;
-- Rule 22 (MOD-12 plan §4.3; ADM A18, AD-11): no admin route returns a group message body. The
-- admin API reads every other column of group_messages; member words reach staff through MOD-09's
-- evidence snapshot (GAP-MOD12-16). A column grant cannot narrow a table grant, so the table's
-- SELECT is taken back and the other columns are granted by name (as messages.body, TRX-243). The
-- worker (purge) and backup (dump) roles keep their table grants.
REVOKE SELECT ON group_messages FROM app_admin_api;
REVOKE SELECT (body) ON group_messages FROM app_admin_api;
GRANT SELECT (group_id, id, created_at, sender_id, kind, reply_to_id, meetup_id, is_pinned,
              safety_flags, deleted_at, deleted_by) ON group_messages TO app_admin_api;
-- What a member may change on their own rows (migration 0071, TRX-243; the row policies
-- cp_member_update and messages_sender_update pick the row): on a participant row, their read
-- position, unread count, mute, archive and read-receipt choice; on a message they sent, its
-- body and deleted_at (the soft delete). Slot, read-only, hidden and safety columns are set by
-- definer functions and the worker; hidden_at is set by the block and unmatch flows and
-- messages.edited_at has no member action (MOD-08 plan §3.2), so neither is granted (migration
-- 0074, TRX-250). Same pattern: table UPDATE taken back, columns granted by name.
REVOKE UPDATE ON conversation_participants, messages FROM app_api;
-- Migration 0087 (TRX-262): the read position and the unread count move only through mark_read(),
-- and a message changes only through delete_message() (a member could otherwise forge either).
GRANT UPDATE (muted_until, archived_at, send_read_receipts) ON conversation_participants TO app_api;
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
              updated_at, country) ON users TO app_api;
--   users.country (P-0949, TRX-724, GAP-MOD03-116): the member's home country, written with their
--   city by the location PUT (member-setup-store saveLocation), in the same transaction as
--   profiles.country; read by GET /v1/me, discovery, GD2's home-country rules and the A35 scopes.
--   profiles: no write to is_hidden or hidden_reason (moderation and trust and safety, on the admin
--   and worker logins), birth_date once created, incognito, show_distance, profile_strength
--   (set_profile_strength, 0076), premium_sections_done or paused_at (set_profile_pause, 0383).
--   spotlight_opt_out is the member's own MF6 switch.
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

-- Migration 0080 (TRX-253, P-0462): member writes bounded to the columns each member route sets,
-- and admin reads kept off secret columns. Each pairs with a row policy in 0080; a column grant
-- cannot narrow a table grant, so the table privilege is taken back first, after the blanket grant.
-- M1 · Data export requests: the member files one; the worker builds and updates it.
REVOKE INSERT, UPDATE, DELETE ON data_export_requests FROM app_api;
GRANT INSERT (user_id, requested_on, privacy_request_id) ON data_export_requests TO app_api;
-- Migration 0184 (P-0592, TRX-377, GAP-MOD16-29): privacy requests. A member opens only an
-- `erase_sensitive` request from LG6 (the row policies of 0184 pick the row and its first state)
-- and never changes or removes one; the admin API and the worker keep their table grants.
REVOKE INSERT, UPDATE, DELETE ON privacy_requests FROM app_api;
GRANT INSERT (user_id, kind, field, due_at, source) ON privacy_requests TO app_api;
-- Migration 0222 (P-0759, TRX-536, GAP-MOD16-58): privacy request evidence. The member API never
-- touches it (row security is on as well); no login deletes a row: a purge is a status change
-- that keeps the id for the request's list and the audit rows.
REVOKE ALL ON privacy_evidence FROM app_api;
REVOKE DELETE ON privacy_evidence FROM app_admin_api, app_worker;
-- Migration 0196 (P-0624, TRX-407): account deletions. A member reads their own rows (the row
-- policy of 0196) and writes them only through request_account_deletion() and
-- cancel_account_deletion(), which run as definer; the admin API and the worker keep their grants.
REVOKE INSERT, UPDATE, DELETE ON account_deletions FROM app_api;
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
              provider_msg_id, device_id, ip, created_at,
              -- P-0979 (migration 0278): the destination's country and the delivery receipts,
              -- for MOD-18's OTP delivery measure (GAP-MOD18-12).
              country, delivered_at, delivery_failed_at)
  ON otp_challenges TO app_admin_api;
GRANT SELECT (id, user_id, device_id, provider, platform, os_permission, is_active, last_success_at,
              invalidated_at, created_at, token_last4)
  ON push_tokens TO app_admin_api;
GRANT SELECT (id, user_id, provider, method, card_brand, card_last4, exp_month, exp_year, is_default,
              created_at, updated_at, removed_at)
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
-- P-1058 (TRX-834; migration 0314): rows past their table's retention, the default partition too.
GRANT EXECUTE ON FUNCTION purge_expired_partition_rows(text, int) TO app_worker;
-- The onboarding purge (migration 0022, GAP-MOD03-21): deletes an account still in onboarding and
-- keeps its consent records under a pseudonym. The worker cannot change the ledger otherwise.
GRANT EXECUTE ON FUNCTION purge_onboarding_user(uuid) TO app_worker;
-- erasure.run deletes a tombstoned member's grants and role history (P-0697, migration 0209).
GRANT EXECUTE ON FUNCTION erase_member_entitlements(uuid) TO app_worker;
-- P-1037 (TRX-813, migration 0305): webhooks.scrub empties old and unverified webhook bodies, and
-- erasure.run a member's.
GRANT EXECUTE ON FUNCTION scrub_webhook_events(integer, integer) TO app_worker;
GRANT EXECUTE ON FUNCTION scrub_member_webhook_events(uuid) TO app_worker;
-- erasure.run spares the messages the message purge would keep (0093's rule; P-0697).
GRANT EXECUTE ON FUNCTION message_purge_held(uuid, uuid) TO app_worker;
-- A36's retention check intro_voice_notes_overdue counts as the purge does, held notes excepted (P-0704).
GRANT EXECUTE ON FUNCTION intro_purge_held(uuid, uuid) TO app_admin_api;
-- The international tab's opening-soon count (0066, MOD-07 rule 17): a count, never the rows.
GRANT EXECUTE ON FUNCTION waitlist_count_outside(iso_country) TO app_api;
-- MOD-15-API-08 (P-0620, TRX-427, migration 0200): the public waitlist joins and confirms only
-- through these two functions; app_api still holds nothing on waitlist_entries.
GRANT EXECUTE ON FUNCTION waitlist_join(uuid, text, sha256_hash, bytea, integer, text, text,
  app_locale, boolean, sha256_hash, text, text, text, text, sha256_hash, text) TO app_api;
GRANT EXECUTE ON FUNCTION waitlist_confirm(sha256_hash) TO app_api;
-- P-1178 (TRX-952, migration 0342): the worker issues waitlist unsubscribe links; the public route
-- marks an entry unsubscribed only through waitlist_unsubscribe.
GRANT EXECUTE ON FUNCTION issue_waitlist_unsubscribe_token(uuid, sha256_hash) TO app_worker;
GRANT EXECUTE ON FUNCTION waitlist_unsubscribe(sha256_hash) TO app_api;
-- P-1051 (TRX-827, migration 0321): the ops notice when a paid-text cap is reached; app_api still
-- holds nothing on admin_notifications.
GRANT EXECUTE ON FUNCTION raise_sms_cap_alert(text, text, timestamptz) TO app_api;
-- mark_likes_seen() (migration 0068, TRX-246): only the member API's likes list calls it.
GRANT EXECUTE ON FUNCTION mark_likes_seen(uuid[]) TO app_api;
-- The member e-mail unsubscribe (0192, P-0560): the worker issues links; the public route reads a
-- link's target and, for marketing, suppresses the member's address in member context.
GRANT EXECUTE ON FUNCTION issue_email_unsubscribe_token(uuid, text, sha256_hash) TO app_worker;
GRANT EXECUTE ON FUNCTION email_unsubscribe_target(sha256_hash) TO app_api;
GRANT EXECUTE ON FUNCTION suppress_marketing_email(uuid) TO app_api;
-- P-1354 (TRX-1129, migration 0362): notifications.deliver puts a Resend hard bounce or complaint on
-- the suppression list only through this definer.
GRANT EXECUTE ON FUNCTION record_email_suppression(citext, text) TO app_worker;
-- P-1159 (TRX-933; migration 0337) · The member's own users.last_active_at, at most once in 15
-- minutes, from startSession and refresh. Granted here too: a fresh cluster runs the migrations
-- before this file creates app_api, so the migration's own grant is skipped there.
GRANT EXECUTE ON FUNCTION touch_member_activity() TO app_api;
-- P-1384 (TRX-1159; migration 0372): a member's tap on their own push (sent or delivered to opened);
-- app_api keeps no UPDATE on notifications.
GRANT EXECUTE ON FUNCTION mark_notification_opened(uuid) TO app_api;
-- The unattached-evidence purge (migration 0114, P-0505): the worker claims evidence nothing uses,
-- deletes the objects, then the rows. The shared reference check is called by those two alone.
GRANT EXECUTE ON FUNCTION claim_unattached_evidence(timestamptz, int, uuid[]) TO app_worker;
GRANT EXECUTE ON FUNCTION finish_evidence_purge(uuid[], timestamptz) TO app_worker;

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
-- MOD-08-API-04 (P-0448, TRX-258, migration 0085): the intro skip, from the member API only.
GRANT EXECUTE ON FUNCTION skip_intro(uuid, uuid, int) TO app_api;
GRANT EXECUTE ON FUNCTION unmatch(uuid, uuid) TO app_api, app_worker;
-- read_watermark() (migration 0082, TRX-255): only the member API's thread read calls it.
GRANT EXECUTE ON FUNCTION read_watermark(uuid) TO app_api;
-- send_message() and record_message_failure() (migration 0084, TRX-257): the member API's chat send.
GRANT EXECUTE ON FUNCTION send_message(uuid, uuid, uuid, message_kind_t, text, uuid, text, uuid[], safety_verdict_t, text[], int) TO app_api;
GRANT EXECUTE ON FUNCTION record_message_failure(uuid, uuid, uuid, send_failure_t, uuid[], bytea) TO app_api;
-- acquire_conversation_slot() (migration 0084): send_message() calls it; the member API's intro skip, decide and request accept will too.
GRANT EXECUTE ON FUNCTION acquire_conversation_slot(uuid, uuid, int) TO app_api;
-- delete_message() and mark_read() (migration 0087, TRX-262): the member API's delete and read marking.
GRANT EXECUTE ON FUNCTION delete_message(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION mark_read(uuid, uuid, uuid) TO app_api;
-- The intro message write path (migration 0074, TRX-250), same actor guard.
GRANT EXECUTE ON FUNCTION send_intro_message(uuid, uuid, prompt_answer_kind_t, text, uuid, int, safety_verdict_t)
  TO app_api, app_worker;
-- Migration 0075 (TRX-249): the match read's seen flag (member API only), and the quota spend,
-- which runs as definer with the same actor guard (member API and worker).
GRANT EXECUTE ON FUNCTION mark_match_seen(uuid) TO app_api;
-- Migration 0124 (P-0516, TRX-307): whether a member's own web plan can be acted on at
-- Flutterwave, for the member API only, which reads no vendor reference (TRX-298).
GRANT EXECUTE ON FUNCTION flutterwave_subscription_actionable(uuid) TO app_api;
-- Migration 0139 (TRX-324, P-0539): a member changes only the answer of their own help vote (row
-- policy help_article_votes_own_change picks the row); the article, the member and the visitor
-- hash never move.
REVOKE UPDATE ON help_article_votes FROM app_api;
GRANT UPDATE (helpful, opened_chat) ON help_article_votes TO app_api;
-- Migration 0140 (TRX-325, P-0540): every help vote goes through cast_help_vote(), which keeps one
-- vote per member or visit and moves the article's counters (rule 3); only the member API casts.
GRANT EXECUTE ON FUNCTION cast_help_vote(uuid, boolean, boolean, bytea) TO app_api;
-- Migration 0143 (TRX-329, P-0544): a member's tickets, replies, read marks, message reads and
-- feedback go through these definers only; their client ids are no API's to read.
GRANT EXECUTE ON FUNCTION open_support_ticket(uuid, text, text, uuid, text) TO app_api;
GRANT EXECUTE ON FUNCTION post_support_message(uuid, uuid, text, text) TO app_api;
GRANT EXECUTE ON FUNCTION mark_support_read(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION support_ticket_messages(uuid, timestamptz, uuid, integer) TO app_api;
GRANT EXECUTE ON FUNCTION send_feedback(uuid, smallint, text, text, platform_t, text) TO app_api;
REVOKE ALL ON support_client_ids FROM app_api;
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
-- 0270 (P-0967, MOD-06 rule 23): a failed forced re-verification withdraws verification as PM4 does.
GRANT EXECUTE ON FUNCTION withdraw_verification(uuid, text, actor_kind_t, uuid) TO app_admin_api;
-- Migration 0086 (TRX-259): the member's only writes to profile_media (definer, 0007 actor guard).
GRANT EXECUTE ON FUNCTION reorder_profile_media(uuid, media_kind_t, uuid[], uuid) TO app_api;
GRANT EXECUTE ON FUNCTION append_profile_media(uuid, uuid) TO app_api;
-- 0256 (P-0886, TRX-661): a slot taken above the current cap in an upgrade flow.
GRANT EXECUTE ON FUNCTION hide_pending_upgrade(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION remove_profile_media(uuid, uuid) TO app_api;
-- Migration 0088 (TRX-263, GAP-MOD06-28): the face check's and the phone step's writes (definers,
-- 0007 actor guard). Only the member API records them; the worker and the console write these
-- tables directly (BYPASSRLS, table grants unchanged).
GRANT EXECUTE ON FUNCTION record_liveness_result(uuid, uuid, verification_result_t) TO app_api;
GRANT EXECUTE ON FUNCTION request_liveness_manual_review(uuid, uuid) TO app_api;
-- P-1378 (migration 0370, TRX-1153): the BL6 read shows the hide end the lapse will set (P-1380).
GRANT EXECUTE ON FUNCTION lapse_hide_end(timestamptz) TO app_api;
-- P-1362 (migration 0364, TRX-1137): the AWS face template's sealed FaceId, or the failure stamp,
-- written by the member API when it reads a passed face check.
GRANT EXECUTE ON FUNCTION record_liveness_face(uuid, uuid, bytea) TO app_api;
GRANT EXECUTE ON FUNCTION record_liveness_face_failed(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION claim_liveness_face(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION record_liveness_face_orphan(uuid, uuid, text) TO app_api;
GRANT EXECUTE ON FUNCTION record_verification(uuid, verification_kind_t, text, text, integer,
                                              verification_result_t, numeric, uuid) TO app_api;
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
-- purge_messages() (migration 0093, TRX-268): only the worker's messages.purge job calls it.
GRANT EXECUTE ON FUNCTION purge_messages(int) TO app_worker;
-- claim_intro_purge() and finish_intro_purge() (migration 0094, TRX-269): only the worker's intro.audio.purge job calls them.
GRANT EXECUTE ON FUNCTION claim_intro_purge(int) TO app_worker;
GRANT EXECUTE ON FUNCTION finish_intro_purge(uuid[]) TO app_worker;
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
GRANT EXECUTE ON FUNCTION freeze_report_group_messages(uuid, uuid) TO app_api;
-- P-0809 (TRX-584, migration 0230; P-0862, 0247 adds the duration): the renditions of chat
-- attachments and intro voice notes the caller may see, for the member API only (0007 actor
-- guard; never across a block).
GRANT EXECUTE ON FUNCTION chat_media_variants(uuid, uuid[]) TO app_api;
-- P-0852 (TRX-626, TRX-639, migration 0248): the edge's /get and QR counts, member API only (the
-- route checks the edge's signature first; web_redirects_daily itself stays out of app_api's reach).
GRANT EXECUTE ON FUNCTION record_redirect_counts(jsonb) TO app_api;
-- P-1038 (TRX-814, migration 0304): a redirect batch counted once, in the same transaction.
GRANT EXECUTE ON FUNCTION claim_redirect_batch(sha256_hash) TO app_api;
-- P-0859 (TRX-633, migration 0260): a website job application, member API only (the route runs the
-- public form pipeline first; careers_jobs and job_applications stay out of app_api's reach, 0155).
GRANT EXECUTE ON FUNCTION submit_job_application(uuid, uuid, jsonb, uuid) TO app_api;
-- P-0871 (TRX-646, migration 0291): an investor document grant's W09 link, member API only (the
-- route runs the token pipeline first; the investor tables stay out of app_api's reach, 0155).
GRANT EXECUTE ON FUNCTION open_investor_grant(sha256_hash) TO app_api;
-- P-0913 (TRX-688, migration 0261): a website story share and a story partner's W08 link, member
-- API only (the routes run the public pipelines first; story_consents stays out of app_api's
-- reach, 0155).
GRANT EXECUTE ON FUNCTION submit_story(uuid, uuid, uuid, jsonb, bytea, bytea, sha256_hash,
  sha256_hash, sha256_hash, sha256_hash, cidr, bytea) TO app_api;
GRANT EXECUTE ON FUNCTION story_partner_token(sha256_hash, text) TO app_api;
-- P-0856 (TRX-630, migration 0253): the website build's live content export and a signed preview
-- link's draft, public keys only, member API only (the routes check the build token or the
-- preview token first; the CMS tables themselves stay out of app_api's reach, 0155).
GRANT EXECUTE ON FUNCTION content_live_export(text) TO app_api;
GRANT EXECUTE ON FUNCTION content_preview(text, uuid, text) TO app_api;
-- P-1070 (TRX-846, migration 0319): retention.purge keeps an archived library item while live
-- content names it; only the worker's CMS media part asks.
GRANT EXECUTE ON FUNCTION media_library_live_uses(uuid) TO app_worker;
-- P-1406 (TRX-1181, migration 0376): A36 and Member 360 show an erased member's objects still
-- pending deletion as a count; only the admin API asks.
GRANT EXECUTE ON FUNCTION member_objects_pending(uuid) TO app_admin_api;
-- MOD-16-API-04 (P-0624, TRX-407, migration 0196): AS3 deletion and AS5 Keep, for the member API
-- only, for the caller's own account (0007 actor guard). MOD-16-API-05 grants its own caller.
GRANT EXECUTE ON FUNCTION request_account_deletion(uuid, text[], text, boolean, text, boolean, text) TO app_api;
GRANT EXECUTE ON FUNCTION cancel_account_deletion(uuid) TO app_api;
-- P-0802 (TRX-577, migration 0233): a member opens their own privacy request (0007 actor guard);
-- the member API holds no other write on privacy_requests than 0184's erase_sensitive insert.
GRANT EXECUTE ON FUNCTION open_member_privacy_request(uuid, privacy_request_t, text) TO app_api;

-- MOD-16-API-03 (P-0627, TRX-411, migration 0197): the member's own export download stamp, for
-- the member API only (it holds no UPDATE on data_export_requests).
GRANT EXECUTE ON FUNCTION record_export_download(uuid, uuid) TO app_api;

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
-- Migration 0120 (TRX-301): the role after a lapse, for BL6 (member API) and billing.grace (worker).
GRANT EXECUTE ON FUNCTION role_after_lapse(uuid, uuid, timestamptz) TO app_api, app_worker;
-- Migration 0123 (TRX-306): shared_spec_keys() is the shared-spec readers' one way to another
-- member's answers in a shared set, consent-gated ones only on a live match under both consents
-- (definer, 0007 actor guard). Only the member API reads shared specs.
GRANT EXECUTE ON FUNCTION shared_spec_keys(uuid, uuid, uuid) TO app_api;
-- Migration 0127 (TRX-310): MOD-10's adapters behind other modules' ports. The Black Badge claim
-- runs at the member's submit; credits and web-plan hand-offs are the console's and the worker's.
GRANT EXECUTE ON FUNCTION claim_badge_payment(uuid, uuid, text[]) TO app_api;
GRANT EXECUTE ON FUNCTION request_web_billing_handoff(uuid, text, text) TO app_admin_api, app_worker;
GRANT EXECUTE ON FUNCTION record_billing_credit(uuid, uuid, int, text) TO app_admin_api, app_worker;
GRANT EXECUTE ON FUNCTION apply_billing_credit(uuid) TO app_admin_api, app_worker;
-- Migration 0129 (TRX-300): the Premium trial. The member API reads eligibility, starts and cancels;
-- billing.sync records store trials. Both read the fingerprint (own, or the store event's member)
-- to compute the keyed identity outside the database.
GRANT EXECUTE ON FUNCTION trial_identity_fingerprint(uuid, uuid) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION trial_eligibility(uuid, bytea) TO app_api;
GRANT EXECUTE ON FUNCTION start_trial(uuid, bytea) TO app_api;
GRANT EXECUTE ON FUNCTION cancel_trial(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION record_store_trial(uuid, payment_provider_t, uuid, timestamptz, bytea) TO app_worker;
-- Meet-up access (migration 0142, P-0543, TRX-328): meetup_visible() is called by the meet-up policies
-- (with the caller's rights), so the member API needs it; LG5's token read and view count are the
-- member API's only (the public share page, no member set). Staff and jobs bypass row security.
GRANT EXECUTE ON FUNCTION meetup_visible(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION meetup_share_view(sha256_hash) TO app_api;
GRANT EXECUTE ON FUNCTION meetup_share_viewed(sha256_hash) TO app_api;
-- 0366 (P-1365): who a meetup.updated frame goes to, and a pair's dates a block just cancelled, for the member API, the console's API and the worker.
GRANT EXECUTE ON FUNCTION meetup_update_audience(uuid) TO app_api, app_admin_api, app_worker;
GRANT EXECUTE ON FUNCTION meetup_pair_cancelled_now(uuid, uuid) TO app_api, app_admin_api, app_worker;
-- Meet-up writes (migration 0154, P-0555, TRX-340): the member's only write paths for meet-ups,
-- answers, proposals and cancels, and rule 29's cancel for a pair (MOD-09's block, in the blocker's
-- request). meetup_actor_guard() and meetup_visible_to() have no grant: only these definers call them.
GRANT EXECUTE ON FUNCTION create_meetup(uuid, meetup_kind_t, text, text, uuid, timestamptz,
                                        timestamptz, uuid, uuid, int, meetup_join_rule_t, boolean,
                                        int) TO app_api;
GRANT EXECUTE ON FUNCTION respond_meetup(uuid, uuid, rsvp_status_t, boolean) TO app_api;
GRANT EXECUTE ON FUNCTION propose_meetup_time(uuid, uuid, timestamptz) TO app_api;
GRANT EXECUTE ON FUNCTION cancel_meetup(uuid, uuid, text) TO app_api;
GRANT EXECUTE ON FUNCTION cancel_meetups_for_pair(uuid, uuid) TO app_api;
-- Trusted contacts (migration 0165, P-0568, TRX-353): the member's add (one opt-in queued) and
-- remove (live share links revoked); 0080's member policies stay the read path.
GRANT EXECUTE ON FUNCTION add_trusted_contact(uuid, text, e164, otp_channel_t, text) TO app_api;
GRANT EXECUTE ON FUNCTION remove_trusted_contact(uuid, uuid) TO app_api;
-- A trusted contact's YES / STOP reply (migration 0180, P-0586, TRX-371): only the worker takes them.
GRANT EXECUTE ON FUNCTION take_trusted_reply() TO app_worker;
GRANT EXECUTE ON FUNCTION opt_out_trusted_number(e164) TO app_worker;
-- Check-ins and help (migration 0161, P-0563, TRX-348): the member's answer and snooze; the
-- escalation write for the member's own help and, as raiseEscalation(), for MOD-09 and MOD-14 on the
-- admin and worker logins. checkin_response_window() and meetup_checkins_sync() have no grant.
GRANT EXECUTE ON FUNCTION answer_checkin(uuid, uuid, text) TO app_api;
GRANT EXECUTE ON FUNCTION snooze_checkin(uuid, uuid) TO app_api;
-- P-1431 (TRX-1206, migration 0382): the member's coarse location on their own check-in (rule 11).
GRANT EXECUTE ON FUNCTION set_checkin_coarse_location(uuid, uuid, double precision, double precision)
  TO app_api;
-- P-0768 (TRX-543, migration 0236): EV6 feedback and its trust signal (rule 22), member API only.
GRANT EXECUTE ON FUNCTION record_meetup_feedback(uuid, uuid, text) TO app_api;
GRANT EXECUTE ON FUNCTION raise_escalation(uuid, escalation_kind_t, uuid, uuid, uuid, uuid)
  TO app_api, app_admin_api, app_worker;
-- Migration 0194 (TRX-404): discovery_candidates() is the deck's one way to rule 12's candidates
-- (definer, 0007 actor guard, card-safe columns only). account_restriction_live() has no grant:
-- only that definer calls it.
-- Migration 0195 (TRX-405): feed.refill rebuilds the deck's cached lists from it on the worker.
GRANT EXECUTE ON FUNCTION discovery_candidates(uuid, text, integer, boolean) TO app_api, app_worker;
-- Migration 0338 (P-1160, TRX-934): deck_recheck() applies the same exclusions to a cached deck
-- page's ids (definer, 0007 actor guard, at most 50), for the member API's card read only: for
-- server-held deck lists only; never pass ids from a request.
GRANT EXECUTE ON FUNCTION deck_recheck(uuid, text, uuid[], boolean) TO app_api;
-- Migration 0303 (P-1034, TRX-810): D17's Incognito and distance switches. The member writes the two
-- profiles columns only through set_profile_privacy() (SECURITY DEFINER; the column UPDATE stays
-- withheld above); incognito_entitled() is read by the member API's spec-profile and deck reads.
GRANT EXECUTE ON FUNCTION set_profile_privacy(uuid, boolean, boolean) TO app_api;
GRANT EXECUTE ON FUNCTION incognito_entitled(member_role_t) TO app_api;
-- Migration 0383 (P-1441, TRX-1216): AS2's and D17's pause, the member's only write to
-- profiles.paused_at (is_hidden stays the admin's and worker's).
GRANT EXECUTE ON FUNCTION set_profile_pause(uuid, boolean) TO app_api;

-- Age checks (MOD-09-API-05, P-0502, migration 0178): the member API writes nothing here directly
-- (the ID goes through submit_age_check(), a guarded definer) and reads, under row-level security,
-- its own requests' columns the member is shown. REVOKE ALL also takes back any column grant, so
-- the read columns are granted again after it; the admin API and the worker keep the blanket grant.
REVOKE ALL ON age_verification_requests FROM app_api;
GRANT SELECT (id, user_id, status, due_at, submitted_at, created_at, member_message_key)
  ON age_verification_requests TO app_api;
GRANT EXECUTE ON FUNCTION submit_age_check(uuid, uuid, text) TO app_api;
-- Its row-level policy names app_api, so on a fresh cluster (migrations before roles) it is made
-- here when missing; where it exists, migration 0178 owns it, so a roles run never replaces it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = current_schema() AND tablename = 'age_verification_requests'
       AND policyname = 'age_check_member_read'
  ) THEN
    CREATE POLICY age_check_member_read ON age_verification_requests
      FOR SELECT TO app_api USING (user_id = app_current_user_id());
  END IF;
END $$;

-- Migration 0203 (TRX-435): the worker refreshes the six analytics views through this definer
-- (only the owner may REFRESH in PostgreSQL 16); no other login may.
GRANT EXECUTE ON FUNCTION refresh_stats_view(text) TO app_worker;
-- MOD-17-DB-01 (P-0594, TRX-379; MOD-17 plan §4.4): the member API reads live IP rules (the rule
-- check of MOD-17-API-02) and upserts the per-prefix rollups (the flusher of MOD-17-API-01; an
-- upsert reads the row it updates), and nothing else of A32: detections, incidents, edge events and
-- the incident reference sequence are the admin API's and the worker's (A32, the four jobs).
REVOKE ALL ON security_detections, security_incidents, edge_security_events FROM app_api;
REVOKE ALL ON SEQUENCE security_incident_ref_seq FROM app_api;
-- MOD-17-DB-followup-member-grants (P-0595, TRX-380; GAP-MOD17-13, coordinator ruling 16 Dec 2026):
-- the member API's reach into these tables is column grants only. A table REVOKE also takes back the
-- column grants of earlier runs. Partitions: every app_api table privilege on the three partitioned
-- parents below is gone, so L2 at the end of this file (and ensure_monthly_partitions() for a new
-- partition) leaves app_api nothing on any partition; it reaches the rows through the parent, where
-- the column grants are checked. No DELETE anywhere: the purges are the worker's.
-- ip_access_rules (no row security): the IP rule check (MOD-17-API-02) reads only whether a live
-- rule of its scopes covers the address: the range, the list, the scope, the expiry and the removal.
-- Never the reason, label, creator, approval, detection or sync columns, nor the id.
REVOKE ALL ON ip_access_rules FROM app_api;
GRANT SELECT (cidr, list, scope, expires_at, removed_at) ON ip_access_rules TO app_api;
-- api_request_ip_rollups: the flusher's per-prefix upsert (MOD-17-API-01), shaped as MOD-00's below:
-- INSERT of every column, ON CONFLICT on the primary key, the counts merged into the stored row. The
-- upsert reads the key (conflict target) and the merged columns, so it SELECTs every column; it
-- never rewrites a key column.
REVOKE ALL ON api_request_ip_rollups FROM app_api;
GRANT SELECT (bucket_start, ip_prefix, asn, country, route_key, user_agent_family, requests, errors,
              rate_limited, status_4xx, status_5xx, p50_ms, p95_ms, p99_ms, bytes_out)
  ON api_request_ip_rollups TO app_api;
GRANT INSERT (bucket_start, ip_prefix, asn, country, route_key, user_agent_family, requests, errors,
              rate_limited, status_4xx, status_5xx, p50_ms, p95_ms, p99_ms, bytes_out)
  ON api_request_ip_rollups TO app_api;
GRANT UPDATE (requests, errors, rate_limited, status_4xx, status_5xx, p50_ms, p95_ms, p99_ms, bytes_out)
  ON api_request_ip_rollups TO app_api;
-- MOD-00's api_request_rollups and api_request_samples (MOD-00 agreed through the coordinator):
-- postgresMetricsSink() upserts the rollups the same way (all columns read for the merge, the key
-- never rewritten) and only inserts samples, reading none back. The sample columns are the sink's
-- plus asn and user_agent_family, which MOD-17-API-01 fills (plan §4); `id` comes from its sequence
-- (the blanket USAGE above), `user_hash` is written by nobody yet.
REVOKE ALL ON api_request_rollups, api_request_samples FROM app_api;
GRANT SELECT (bucket_start, route_key, method, status_class, platform, country, requests, errors,
              rate_limited, p50_ms, p95_ms, p99_ms, bytes_in, bytes_out)
  ON api_request_rollups TO app_api;
GRANT INSERT (bucket_start, route_key, method, status_class, platform, country, requests, errors,
              rate_limited, p50_ms, p95_ms, p99_ms, bytes_in, bytes_out)
  ON api_request_rollups TO app_api;
GRANT UPDATE (requests, errors, rate_limited, p50_ms, p95_ms, p99_ms, bytes_in, bytes_out)
  ON api_request_rollups TO app_api;
GRANT INSERT (at, request_id, route_key, method, status, latency_ms, ip_prefix, platform,
              app_version, error_code, country, asn, user_agent_family)
  ON api_request_samples TO app_api;

-- Analytics: aggregates only.
GRANT SELECT ON mv_admin_daily_kpis, mv_revenue_daily, mv_moderation_sla, v_research_summary TO app_readonly;
GRANT SELECT ON mv_admin_daily_kpis_by_country, mv_active_users_daily, store_installs_daily, api_request_ip_rollups TO app_readonly;
-- P-1092 (TRX-868, migration 0326): no function of ours is executable by PUBLIC. The invoker
-- helpers are granted to the app logins that reach them (defaults, row policies, a view, checks,
-- app code); trigger functions need no grant (firing never checks EXECUTE).
GRANT EXECUTE ON FUNCTION
  admin_audit_row_hash(bytea, jsonb), admin_consume_recovery_code(uuid, bytea, inet),
  admin_issue_recovery_codes(uuid, bytea[]), age_years(date, date), app_current_user_id(),
  app_env(), compute_member_role(uuid, timestamptz), config_int(text, integer),
  content_run_schedule(), content_workflow_tables(), daily_spec_cap(member_role_t),
  has_legal_hold(text, uuid), jsonb_has_secret_keys(jsonb), legal_hold_ref(bigint),
  monthly_partition_retention(text), offer_end_expired(), offer_issue_code(uuid),
  security_incident_ref(bigint), site_path(text, text, text), uuid_v7(timestamptz)
  TO app_api, app_admin_api, app_worker;
GRANT EXECUTE ON FUNCTION app_current_user_id(), app_env(), compute_member_role(uuid, timestamptz)
  TO app_readonly;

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

-- MOD-18 (P-0601, TRX-385, closes GAP-MOD18-22; api-coordinator 16 Dec 2026): the member API gets
-- nothing on the analytics rollups, the store and website aggregates, the A34 saved reports and
-- schedules, or the A35 research tables: the blanket grant above reaches them, none has row
-- security, and only the admin API (app_admin_api) and the worker read or write them.
-- `analytics_events` keeps the member API's INSERT (POST /v1/events, the billing-trials event) and
-- SELECT on `id` alone, which the ingest's `INSERT ... RETURNING id` needs; nothing else of a row is
-- readable, and it neither updates nor deletes (erasure deletes run as app_worker, MOD-16's
-- `erasure.run`). Before the partition step below, which copies the parent's privileges.
REVOKE ALL ON mv_admin_daily_kpis, mv_admin_daily_kpis_by_country, mv_active_users_daily,
              mv_moderation_sla, mv_revenue_daily, mv_city_weekly_joins, store_installs_daily,
              web_redirects_daily, analytics_saved_reports, scheduled_exports, research_studies,
              research_tasks, research_participants, research_sessions, research_task_results,
              research_findings, v_research_summary
  FROM app_api;
REVOKE SELECT, UPDATE, DELETE ON analytics_events FROM app_api;
GRANT SELECT (id) ON analytics_events TO app_api;
-- P-0957 (TRX-732; migration 0275): when each analytics view was last refreshed. Only
-- refresh_stats_view() writes it, as its owner; the admin API reads it for the overview's `as_of`
-- (rule 16), and nothing else needs it.
REVOKE ALL ON stats_view_refreshes FROM app_api;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON stats_view_refreshes FROM app_admin_api, app_worker;
-- P-1038 (TRX-814; migration 0304): the hashes of counted edge redirect batches. Only
-- claim_redirect_batch() reads or writes them, as their owner; no app login needs the table.
REVOKE ALL ON redirect_event_batches FROM app_api, app_admin_api, app_worker;

-- P-0959 (TRX-734, GAP-MOD18-23; migration 0267) · The member API's login holds no privilege on
-- an object without row security unless it uses it: these 29 tables and views are read and written
-- only by the admin API and the worker (or by no one), yet the blanket grant above gave app_api
-- SELECT, INSERT, UPDATE and DELETE on them. `app-api-grants.test.ts` fails on the next such object:
-- each one app_api can reach has row security on or sits on its allow-list with the reason.
REVOKE ALL ON admin_audit_log, billing_credits, broadcast_campaigns, carrier_checks, disputes,
              email_suppressions, entitlements, feature_waitlist, identity_links, invoice_counter,
              job_run_requests, legal_holds, moderation_case_watchers, notification_push_tickets,
              offer_campaigns, offer_code_pools, payouts, reconciliation_items, reconciliation_runs,
              risk_ips, role_history, trusted_contact_messages, vendor_health_checks, worker_jobs,
              v_admin_effective_permissions, v_admin_mfa_gaps, v_offer_pool_stock,
              v_public_plan_prices, v_role_drift
  FROM app_api;

-- P-0962 (TRX-737; migration 0276) · On the objects of P-0959's allow-list, the member API's login
-- holds exactly the privileges it uses: the blanket grant above gives it SELECT, INSERT, UPDATE and
-- DELETE, and these take back the rest (`app-api-grants.test.ts` asserts each object's privileges
-- exactly; P-0962's entry records how each use was traced, indirect ones included).
-- redeem_beta_invite() is SECURITY DEFINER since 0276, so beta_invites is closed to app_api.
GRANT EXECUTE ON FUNCTION redeem_beta_invite(bytea, uuid) TO app_api;
REVOKE ALL ON beta_invites FROM app_api;
REVOKE INSERT, UPDATE, DELETE ON abuse_rules, account_restrictions, app_versions, cities, countries, decision_reasons,
                                feature_flag_overrides, feature_flags, help_categories,
                                i18n_publishes, i18n_strings, in_app_announcements,
                                industries, languages, legal_documents, maintenance_windows,
                                message_effects, notification_categories,
                                notification_templates, option_sets, options,
                                plan_compare_rows, plans, prices, products, prompts,
                                rate_limit_policies, refunds, report_reasons, risk_devices,
                                role_entitlements, site_settings, v_chat_list,
                                v_current_consents, v_fresh_matches, v_likes_received,
                                v_member_entitlements, v_unread_counts, venues, vibe_tags
  FROM app_api;
REVOKE SELECT, UPDATE, DELETE ON abuse_rule_failures, account_lockouts, login_attempts
  FROM app_api;
REVOKE INSERT, DELETE ON help_articles
  FROM app_api;
REVOKE SELECT, DELETE ON abuse_rule_hits
  FROM app_api;
REVOKE UPDATE, DELETE ON notifications, safety_briefing_acks, upgrade_progress
  FROM app_api;
REVOKE DELETE ON age_gate_blocks, appeals, contact_submissions, devices, moderation_cases,
                new_device_challenges, newsletter_subscribers, notification_preferences,
                oauth_identities, otp_challenges, password_resets, phone_numbers,
                refresh_tokens, reports, sessions, user_settings, web_uploads,
                webhook_events
  FROM app_api;
REVOKE INSERT ON moderation_actions
  FROM app_api;
REVOKE UPDATE ON international_countries, lapse_choices, partner_preference_languages,
                partner_preference_options, partner_preference_sections
  FROM app_api;
-- P-1055 (TRX-831; migration 0311): the contact form's attach is the member API's only write to
-- web_uploads, so it holds UPDATE on those two columns only (never scan_status).
REVOKE UPDATE ON web_uploads FROM app_api;
GRANT UPDATE (attached_to_type, attached_to_id) ON web_uploads TO app_api;

-- P-0976 (TRX-751, GAP-MOD00-99; migration 0280) · The member API's login holds exactly the sequence
-- privileges it uses: the blanket grant above gives USAGE and SELECT on every sequence; it keeps
-- USAGE on the six serial defaults its own inserts evaluate and SELECT on none (no currval or
-- lastval). Identity columns need no sequence privilege; definer functions run as the owner.
-- `app-api-grants.test.ts` lists every sequence in `public` with what app_api holds and why.
REVOKE ALL ON SEQUENCE abuse_rule_failures_id_seq, abuse_rule_hits_id_seq, admin_audit_log_id_seq,
                      admin_login_attempts_id_seq, cities_id_seq, edge_security_events_id_seq,
                      help_categories_id_seq, industries_id_seq, job_application_ref_seq,
                      journal_categories_id_seq, legal_hold_ref_seq, login_attempts_id_seq,
                      options_id_seq, products_id_seq, prompts_id_seq, reaction_history_id_seq,
                      refund_ref_seq, role_history_id_seq, safety_escalation_ref_seq,
                      subscription_events_id_seq, support_ticket_ref_seq, trust_signals_id_seq,
                      vendor_health_checks_id_seq, vibe_tags_id_seq
  FROM app_api;
REVOKE SELECT ON SEQUENCE analytics_events_id_seq, api_request_samples_id_seq, appeal_ref_seq, contact_public_ref_seq,
                          privacy_request_ref_seq, report_public_ref_seq
  FROM app_api;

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

-- 0108 · MOD-16-DB-followup-erasure-fk-conflicts (P-0500; TRX-288; coordinator 14 Dec 2026): the
-- foreign keys of built tables that a deletion of the referenced row could not follow.
--
-- P-0496's sweep found keys ON DELETE SET NULL on columns a CHECK forbids from being null under
-- some state, so the referenced row's DELETE failed with a CHECK error (23514) or an append-only
-- refusal. This fixes those in tables already on develop, one decision per column:
--
--   * RESTRICT where the reference is a record that must stay: the deletion is refused up front
--     with a foreign-key error (23503) that says what holds it, instead of a CHECK error:
--       - consent_records.user_id (MOD-03): a member with consent rows is deleted only after their
--         rows are pseudonymised (0022's design, GAP-MOD03-21); purge_onboarding_user() does that
--         first, so the null is never written by the key and nothing it does changes;
--       - countries.emergency_number_verified_by (MOD-02): who verified a country's emergency
--         number stays on record; an admin is deactivated, not deleted;
--       - broadcast_campaigns.approval_id, in_app_announcements.approval_id (MOD-11): the approval a
--         sent broadcast or a published announcement went out under stays (four-eyes record);
--       - notifications.broadcast_id (MOD-11): a broadcast with outbox rows is cancelled, not
--         deleted; its rows carry no template of their own.
--   * NO ACTION for conversations.match_id (MOD-08): a member's erasure deletes their matches and
--     their conversations in one statement (both cascade from users); under SET NULL an open match
--     conversation broke its CHECK half-way through. NO ACTION checks at the end of the statement,
--     when the conversation is gone too; a match deleted on its own while a conversation names it
--     is still refused.
--   * Write time for reverification_requests.badge_application_id (MOD-06): "a completed request
--     names its application" is checked when a request is written as completed, by a BEFORE INSERT
--     OR UPDATE trigger, and the CHECK is dropped, so a completed request outlives the application
--     a retention purge removes (SET NULL stays).
--
-- Each key is found by its table and column, dropped, and added again NOT VALID, then validated in
-- its own statement. The migrator runs this file in one transaction, so the ADD's lock is still held
-- until commit; that is acceptable on these small tables. Every key had the default ON UPDATE
-- NO ACTION and was not DEFERRABLE, which the re-added keys keep.
--
-- Run notes
--   * No data changes: rows that pass the old rules pass the new ones.
--   * Safe to run a second time.

CREATE OR REPLACE FUNCTION pg_temp.replace_fk(p_table regclass, p_column text, p_ref text,
                                              p_name text, p_on_delete text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN
    SELECT c.conname FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = p_table AND c.contype = 'f' AND a.attname = p_column
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', p_table, v_name);
  END LOOP;
  EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s ON DELETE %s NOT VALID',
                 p_table, p_name, p_column, p_ref, p_on_delete);
  EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', p_table, p_name);
END;
$$;

SELECT pg_temp.replace_fk('consent_records', 'user_id', 'users(id)',
                          'consent_records_user_id_fkey', 'RESTRICT');
SELECT pg_temp.replace_fk('countries', 'emergency_number_verified_by', 'admin_users(id)',
                          'countries_emergency_number_verified_by_fkey', 'RESTRICT');
SELECT pg_temp.replace_fk('broadcast_campaigns', 'approval_id', 'admin_approvals(id)',
                          'broadcast_campaigns_approval_id_fkey', 'RESTRICT');
SELECT pg_temp.replace_fk('in_app_announcements', 'approval_id', 'admin_approvals(id)',
                          'in_app_announcements_approval_id_fkey', 'RESTRICT');
SELECT pg_temp.replace_fk('notifications', 'broadcast_id', 'broadcast_campaigns(id)',
                          'notifications_broadcast_id_fkey', 'RESTRICT');
SELECT pg_temp.replace_fk('conversations', 'match_id', 'matches(id)',
                          'conversations_match_id_fkey', 'NO ACTION');

-- reverification_requests: the completed-request rule moves to write time.
DO $$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'reverification_requests'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%badge_application_id IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE reverification_requests DROP CONSTRAINT %I', v_name);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION reverification_completed_names_application() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status = 'completed'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'completed')
     AND (NEW.completed_at IS NULL OR NEW.badge_application_id IS NULL) THEN
    RAISE EXCEPTION 'reverification_requests: a completed request names its time and application'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION reverification_completed_names_application() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_reverification_completed ON reverification_requests;
CREATE TRIGGER trg_reverification_completed BEFORE INSERT OR UPDATE ON reverification_requests
  FOR EACH ROW EXECUTE FUNCTION reverification_completed_names_application();

-- completed_at must still be set on every completed row (that part of the old CHECK never involved
-- the key).
ALTER TABLE reverification_requests DROP CONSTRAINT IF EXISTS ck_reverification_completed_at;
ALTER TABLE reverification_requests ADD CONSTRAINT ck_reverification_completed_at
  CHECK (status <> 'completed' OR completed_at IS NOT NULL) NOT VALID;
ALTER TABLE reverification_requests VALIDATE CONSTRAINT ck_reverification_completed_at;

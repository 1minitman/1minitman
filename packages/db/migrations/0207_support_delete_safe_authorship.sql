-- 0207 · MOD-14-DB-followup-delete-safe-authorship (P-0682; TRX-462; GAP-MOD14-18; TRX-288;
-- coordinator, 18 Dec 2026): MOD-14's foreign keys that the referenced row's deletion could not
-- follow. The same fix as 0105 made for MOD-09.
--
-- A foreign key ON DELETE SET NULL on a column that a CHECK (or a trigger) forbids from being null
-- turns the referenced row's DELETE into an error, half-way. TRX-288's rule: such a key is RESTRICT
-- where the referenced row is a record that must stay, or SET NULL with the rule checked at write
-- time where the row must outlive the referenced one. Five keys in MOD-14's tables (P-0500):
--
-- 1. help_articles.approved_by and native_reviewed_by → admin_users. Who approved, or natively
--    reviewed, published help content stays attributable; the content workflow trigger refuses an
--    approved or published article with no approver, so a SET NULL failed there. RESTRICT: an
--    admin who acted is deactivated, not deleted (TRX-285, 0105 §3; MOD-01).
-- 2. support_messages.author_admin_id → admin_users. An agent's message names its agent
--    (`CHECK (author_kind <> 'agent' OR author_admin_id IS NOT NULL)`) for the 24-month support
--    retention. RESTRICT, as 1.
-- 3. support_tickets.user_id → users. `CHECK (user_id IS NOT NULL OR contact_email IS NOT NULL)`
--    refused the null a member's deletion writes on a ticket with no contact e-mail. The ticket
--    outlives the member (24 months after close, TRX-058), so the key stays SET NULL: the CHECK is
--    dropped and a trigger keeps the rule everywhere but there, as 0105 §1 did for reports. A ticket
--    with neither reads as "member removed".
-- 4. help_article_votes.user_id → users. `CHECK (user_id IS NOT NULL OR anon_device_hash IS NOT
--    NULL)`: the same as 3. The vote outlives the member so that the article's helpful_yes / no
--    counters stay in step with the vote rows (MOD-14 rule 3); a cascade would leave them wrong.
--
-- Erasure (1MM-DB-06 §6.3) keeps the users row as a tombstone, so 3 and 4 fire only on a real
-- users-row delete (the onboarding purge, a hard delete); what erasure does with these rows is
-- GAP-MOD14-59 (MOD-16-WRK-02).
--
-- Run notes
--   * No data changes: rows that pass the old rules pass the new ones.
--   * The keys are added NOT VALID and validated in their own statements, so the tables are not
--     held under an exclusive lock while their rows are checked.
--   * Safe to run a second time.

-- 1 and 2 ------------------------------------------------------------------------------------
ALTER TABLE help_articles DROP CONSTRAINT IF EXISTS help_articles_approved_by_fkey;
ALTER TABLE help_articles ADD CONSTRAINT help_articles_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE help_articles VALIDATE CONSTRAINT help_articles_approved_by_fkey;

ALTER TABLE help_articles DROP CONSTRAINT IF EXISTS help_articles_native_reviewed_by_fkey;
ALTER TABLE help_articles ADD CONSTRAINT help_articles_native_reviewed_by_fkey
  FOREIGN KEY (native_reviewed_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE help_articles VALIDATE CONSTRAINT help_articles_native_reviewed_by_fkey;

ALTER TABLE support_messages DROP CONSTRAINT IF EXISTS support_messages_author_admin_id_fkey;
ALTER TABLE support_messages ADD CONSTRAINT support_messages_author_admin_id_fkey
  FOREIGN KEY (author_admin_id) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE support_messages VALIDATE CONSTRAINT support_messages_author_admin_id_fkey;

-- 3 ------------------------------------------------------------------------------------------
ALTER TABLE support_tickets DROP CONSTRAINT IF EXISTS support_tickets_check;

-- A definer, so its look-up of the member's users row is never narrowed by the caller's row-level
-- security: a member hidden from the caller must not read as removed.
CREATE OR REPLACE FUNCTION support_tickets_names_someone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.user_id IS NULL AND NEW.contact_email IS NULL THEN
    -- The member's deletion is the one way to lose both: by then the users row is gone.
    IF TG_OP = 'INSERT' OR OLD.user_id IS NULL
       OR EXISTS (SELECT 1 FROM public.users u WHERE u.id = OLD.user_id) THEN
      RAISE EXCEPTION 'support_tickets: a ticket names its member or a contact e-mail'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION support_tickets_names_someone() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_support_tickets_names_someone ON support_tickets;
CREATE TRIGGER trg_support_tickets_names_someone
  BEFORE INSERT OR UPDATE OF user_id, contact_email ON support_tickets
  FOR EACH ROW EXECUTE FUNCTION support_tickets_names_someone();

-- 4 ------------------------------------------------------------------------------------------
ALTER TABLE help_article_votes DROP CONSTRAINT IF EXISTS help_article_votes_check;

CREATE OR REPLACE FUNCTION help_article_votes_names_voter() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.user_id IS NULL AND NEW.anon_device_hash IS NULL THEN
    -- The member's deletion is the one way to lose both: by then the users row is gone.
    IF TG_OP = 'INSERT' OR OLD.user_id IS NULL
       OR EXISTS (SELECT 1 FROM public.users u WHERE u.id = OLD.user_id) THEN
      RAISE EXCEPTION 'help_article_votes: a vote names its member or a device'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION help_article_votes_names_voter() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_help_article_votes_names_voter ON help_article_votes;
CREATE TRIGGER trg_help_article_votes_names_voter
  BEFORE INSERT OR UPDATE OF user_id, anon_device_hash ON help_article_votes
  FOR EACH ROW EXECUTE FUNCTION help_article_votes_names_voter();

-- 0105 · MOD-09-DB-followup-report-subject-erasure (P-0496; TRX-285; GAP-MOD09-39; coordinator
-- 14 Dec 2026): MOD-09's foreign keys that the referenced row's deletion could not follow.
--
-- A foreign key ON DELETE SET NULL on a column that a CHECK (or NOT NULL) forbids from being null
-- turns the referenced row's DELETE into an error. The schema sweep (P-0496) found three in
-- MOD-09's tables; the others are listed in P-0496 with their owners.
--
-- 1. reports.reported_user_id (GAP-MOD09-39). `CHECK (subject_type <> 'user' OR reported_user_id
--    IS NOT NULL)` refused the null the erasure of a reported member writes, so that member's users
--    row could not be deleted. MOD-09 rule 4 keeps the report and its evidence after erasure, so
--    the CHECK is dropped and a trigger keeps the rule everywhere but there: a person report that
--    names no member is refused (23514, as the CHECK did) on insert, and on an update unless the
--    member's users row is gone, which is the erasure's SET NULL. A null reported member on an
--    existing report reads as "erased".
-- 2. moderation_cases.claimed_by. `CHECK (status <> 'claimed' OR claimed_by IS NOT NULL)` refused
--    the deletion of an admin holding a claim. A BEFORE UPDATE trigger now hands such a case back to
--    the queue (status `queued`, no claim time) when its claimer is removed, as the stale-claim
--    release does.
-- 3. moderation_actions.admin_id. An admin's sanctions stay attributable for the ledger's seven
--    years ([DD §9]), and the ledger is append-only (`trg_mod_actions_immutable`), so nulling the
--    admin was never possible: the key is made ON DELETE RESTRICT, which says so. An admin with
--    sanctions is deactivated, not deleted (MOD-01).
--    The key is added NOT VALID and validated in its own statement, so the table is not held
--    under an exclusive lock while its rows are checked.
--
-- Run notes
--   * No data changes: rows that pass the old rules pass the new ones.
--   * Safe to run a second time.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_check1;

-- A definer, so its look-up of the member's users row is never narrowed by the caller's row-level
-- security: a member hidden from the caller must not read as erased.
CREATE OR REPLACE FUNCTION reports_person_names_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.subject_type = 'user' AND NEW.reported_user_id IS NULL THEN
    -- An erasure's SET NULL is the one way to lose the member: by then the users row is gone.
    IF TG_OP = 'INSERT' OR OLD.reported_user_id IS NULL
       OR EXISTS (SELECT 1 FROM public.users u WHERE u.id = OLD.reported_user_id) THEN
      RAISE EXCEPTION 'reports: a report of a person names the member'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION reports_person_names_member() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_reports_person_names_member ON reports;
CREATE TRIGGER trg_reports_person_names_member
  BEFORE INSERT OR UPDATE OF reported_user_id, subject_type ON reports
  FOR EACH ROW EXECUTE FUNCTION reports_person_names_member();

-- 2 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION moderation_cases_release_removed_claimer() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status = 'claimed' AND NEW.claimed_by IS NULL AND OLD.claimed_by IS NOT NULL THEN
    NEW.status := 'queued';
    NEW.claimed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION moderation_cases_release_removed_claimer() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_cases_release_removed_claimer ON moderation_cases;
CREATE TRIGGER trg_cases_release_removed_claimer BEFORE UPDATE OF claimed_by ON moderation_cases
  FOR EACH ROW EXECUTE FUNCTION moderation_cases_release_removed_claimer();

-- 3 ------------------------------------------------------------------------------------------
ALTER TABLE moderation_actions DROP CONSTRAINT IF EXISTS moderation_actions_admin_id_fkey;
ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_admin_id_fkey
  FOREIGN KEY (admin_id) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE moderation_actions VALIDATE CONSTRAINT moderation_actions_admin_id_fkey;

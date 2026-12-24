-- 0209 · MOD-16-WRK-02 part two, the erasure engine `erasure.run` (P-0697; TRX-474; plan approved by
-- api-coordinator, 18 Dec 2026; 1MM-DB-06 §6.3–§6.4). Phase: expand.
--
-- 1. account_deletions gains the engine's bookkeeping: `attempts`, the last failure (`failed_at`,
--    `error`: an error code and class, never member data) and the legal-hold skips
--    (`last_held_at`, `held_count`). A failed attempt leaves the row `scheduled`, so the next run
--    tries again; the held and failed rows are what the console's deletion queue shows.
-- 2. erase_member_entitlements(member): MOD-10 rule 4 lets only definer functions write
--    `entitlement_grants` and `role_history` (0115, roles.sql). Erasure deletes both and resets the
--    tombstone's cached role and plan (the `users_role_by_definer` trigger). It acts only on a
--    tombstone (`users.status = 'deleted'`, written earlier in the same transaction by the job) and
--    only while the member's deletion is `scheduled` and due, so it cannot strip a live member.
--    EXECUTE: app_worker (roles.sql).
-- 3. 0105's report rule, tombstone variant: under the tombstone the users row is never deleted, so
--    the old test ("the users row is gone") never let erasure detach a report's member. A report of
--    a person may now lose its member when the member's users row is gone or is a tombstone
--    (status `deleted`); everywhere else the rule is unchanged (23514).
-- 4. `erasure.run` daily at 04:40 UTC, after `sensitive.erase` (04:20) and before the day starts.
--    The job refuses to run in production until the tombstone (GAP-DB06-01, TRX-094) is ruled and
--    every counsel row of the erasure manifest is signed (coordinator, 18 Dec 2026).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE on the new function is granted there.
--   * No data changes. Safe to run a second time.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE account_deletions ADD COLUMN IF NOT EXISTS attempts int NOT NULL DEFAULT 0;
ALTER TABLE account_deletions ADD COLUMN IF NOT EXISTS failed_at timestamptz;
ALTER TABLE account_deletions ADD COLUMN IF NOT EXISTS error text;
ALTER TABLE account_deletions ADD COLUMN IF NOT EXISTS last_held_at timestamptz;
ALTER TABLE account_deletions ADD COLUMN IF NOT EXISTS held_count int NOT NULL DEFAULT 0;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_account_deletions_error') THEN
    ALTER TABLE account_deletions ADD CONSTRAINT ck_account_deletions_error
      CHECK (char_length(error) <= 200 AND attempts >= 0 AND held_count >= 0);
  END IF;
END $$;
COMMENT ON COLUMN account_deletions.attempts IS 'erasure.run attempts that failed (P-0697, 0209); the row stays scheduled and is retried.';
COMMENT ON COLUMN account_deletions.error IS 'The last failure of erasure.run: an error code and class only, never member data (P-0697, 0209).';
COMMENT ON COLUMN account_deletions.last_held_at IS 'The last erasure.run that skipped this deletion under a legal hold (MOD-16 rule 19; P-0697, 0209).';

-- 2 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION erase_member_entitlements(p_user uuid)
RETURNS TABLE (o_grants int, o_history int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_grants int; v_history int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_user AND u.status = 'deleted')
     OR NOT EXISTS (SELECT 1 FROM account_deletions d
                     WHERE d.user_id = p_user AND d.status = 'scheduled' AND d.scheduled_for <= now()) THEN
    RAISE EXCEPTION 'erase_member_entitlements: % is not a due erasure', p_user
      USING ERRCODE = '55000';
  END IF;
  DELETE FROM entitlement_grants WHERE user_id = p_user;
  GET DIAGNOSTICS v_grants = ROW_COUNT;
  UPDATE users SET role = 'BASIC', plan = 'free', is_verified = false, verified_at = NULL
   WHERE id = p_user;
  DELETE FROM role_history WHERE user_id = p_user;
  GET DIAGNOSTICS v_history = ROW_COUNT;
  RETURN QUERY SELECT v_grants, v_history;
END $$;
REVOKE ALL ON FUNCTION erase_member_entitlements(uuid) FROM PUBLIC;
COMMENT ON FUNCTION erase_member_entitlements(uuid) IS
  'erasure.run (P-0697, TRX-474): deletes a tombstoned member''s entitlement grants and role history and resets the cached role and plan. Refuses anything but a tombstone whose deletion is scheduled and due. EXECUTE: app_worker.';

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION reports_person_names_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.subject_type = 'user' AND NEW.reported_user_id IS NULL THEN
    -- Erasure is the one way to lose the member: by then the users row is gone or a tombstone.
    IF TG_OP = 'INSERT' OR OLD.reported_user_id IS NULL
       OR EXISTS (SELECT 1 FROM public.users u
                   WHERE u.id = OLD.reported_user_id AND u.status <> 'deleted') THEN
      RAISE EXCEPTION 'reports: a report of a person names the member'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION reports_person_names_member() FROM PUBLIC;

-- 4 ------------------------------------------------------------------------------------------
UPDATE worker_jobs SET cron = '40 4 * * *' WHERE name = 'erasure.run' AND cron IS NULL;

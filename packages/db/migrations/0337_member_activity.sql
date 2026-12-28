-- 0337 · P-1159 (TRX-933; MOD-03 sessions, read by MOD-05, MOD-07, MOD-11, MOD-18): the writer of
-- users.last_active_at. Phase: expand (a function, a trigger condition and a one-time backfill; no
-- table, column or grant change on users).
--
-- The P-1158 survey found that nothing set users.last_active_at: only erasure cleared it. Its
-- readers therefore saw NULL for every member: D1·F "active this week" gave an empty deck, a
-- broadcast to `active_within_days` reached no one, the analytics "active" base (TRX-733) was 0,
-- rule 13's "recently active" never ranked anyone, and the console's "last active" stayed empty.
--
--   * touch_member_activity() sets the caller's own row to now(), at most once in 15 minutes
--     (1MM-DB-04 "Rules" 1: once per member per interval, not per request, because the column is
--     indexed). The WHERE is the throttle, so any number of calls rewrites the index entry at most
--     once per interval. SECURITY DEFINER because app_api has no UPDATE on the column (roles.sql,
--     P-0459's narrow users grants stay as they are); the caller is app_current_user_id(), never
--     an argument, so a member can only touch their own row. Called by the API when a session
--     starts and at every refresh (access tokens live 15 minutes), in that member transaction.
--   * Invisible (Gold) members are touched too: Invisible changes presence only ("Active now",
--     ADR-0064, TRX-235); last_active_at is a coarse 7-day filter and ranking bucket, never shown
--     to members (coordinator, 27 Dec 2026).
--   * trg_users_upd (set_updated_at) skips an update that changes last_active_at and nothing else,
--     so users.updated_at keeps meaning "the member's row changed", not "the member was active".
--     Every other update stamps it as before.
--   * Backfill: a member with no value takes the latest sessions.last_used_at (moved at every
--     refresh), so the readers above work from the release instead of a week later. Deleted
--     members are left alone (erasure cleared theirs).

CREATE OR REPLACE FUNCTION touch_member_activity()
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_member uuid := app_current_user_id();
BEGIN
  -- The 0007 actor guard's member half: only a member transaction may call it.
  IF v_member IS NULL THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  UPDATE users
     SET last_active_at = now()
   WHERE id = v_member
     AND deleted_at IS NULL
     AND (last_active_at IS NULL OR last_active_at < now() - interval '15 minutes');
END $$;
COMMENT ON FUNCTION touch_member_activity() IS
  'Sets the calling member''s users.last_active_at (app_current_user_id()) to now(), at most once in 15 minutes (1MM-DB-04 Rules 1). Called by the API when a session starts and at each refresh. Invisible members are touched too (presence only, ADR-0064, TRX-235). Migration 0337 (P-1159, TRX-933).';
REVOKE ALL ON FUNCTION touch_member_activity() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION touch_member_activity() TO app_api;
  END IF;
END $$;

-- updated_at for everything but an activity-only update (the condition is evaluated per row).
DROP TRIGGER IF EXISTS trg_users_upd ON users;
CREATE TRIGGER trg_users_upd BEFORE UPDATE ON users FOR EACH ROW
  WHEN (
    OLD.last_active_at IS NOT DISTINCT FROM NEW.last_active_at
    OR (to_jsonb(OLD) - 'last_active_at' - 'updated_at')
       IS DISTINCT FROM (to_jsonb(NEW) - 'last_active_at' - 'updated_at')
  )
  EXECUTE FUNCTION set_updated_at();

-- One-time backfill (re-running it changes nothing: only NULL rows are set).
UPDATE users u
   SET last_active_at = s.last_used
  FROM (SELECT user_id, max(last_used_at) AS last_used FROM sessions GROUP BY user_id) s
 WHERE s.user_id = u.id
   AND u.last_active_at IS NULL
   AND u.deleted_at IS NULL;

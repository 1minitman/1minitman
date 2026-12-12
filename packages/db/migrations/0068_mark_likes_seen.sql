-- MOD-07-API-06 (P-0432; TRX-246; MOD-07 rule 21).
--
-- mark_likes_seen(reaction ids): reading a likes page sets `reactions.seen_by_target_at` on the
-- received reactions it showed. reactions is under row-level security with SELECT (actor or target)
-- and INSERT (actor) only, so the member's own transaction cannot write the column, and an UPDATE
-- policy for the target would let them rewrite any column of a reaction they received. Like
-- is_blocked_pair() and has_current_consent() the function runs as its owner, writes that one
-- column and nothing else, and only on reactions whose target is the calling member
-- (app_current_user_id()) and that were not seen yet; it returns how many it marked. It pins
-- pg_temp last in its search_path and is not executable by PUBLIC: roles.sql grants it to app_api
-- only (the likes list is its one caller).
--
-- Run notes
--   * Additive; safe on a live database. CREATE OR REPLACE keeps a re-run harmless.
--   * Down: DROP FUNCTION mark_likes_seen(uuid[]).

CREATE OR REPLACE FUNCTION mark_likes_seen(p_reaction_ids uuid[]) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH marked AS (
    UPDATE reactions SET seen_by_target_at = now()
     WHERE id = ANY(p_reaction_ids)
       AND target_id = app_current_user_id()
       AND seen_by_target_at IS NULL
    RETURNING 1)
  SELECT count(*)::int FROM marked;
$$;

COMMENT ON FUNCTION mark_likes_seen(uuid[]) IS
  'Sets reactions.seen_by_target_at on the calling member''s received reactions not seen yet; returns the count. Called only by the likes list (TRX-246).';

REVOKE EXECUTE ON FUNCTION mark_likes_seen(uuid[]) FROM PUBLIC;

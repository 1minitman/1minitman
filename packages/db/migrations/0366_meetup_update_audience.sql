-- 0366 · P-1365 (TRX-1140, GAP-MOD13-11): who a meetup.updated frame goes to.
-- Phase: expand; two functions added, no table change.
--
-- `meetup.updated {meetup_id, status}` (TRX-034) tells the members who can read a meet-up that its
-- status changed. A frame never tells anyone more than their own read would (coordinator,
-- 31 Dec 2026), and every meet-up read and write is gated by `meetup_visible_to(meetup, actor)`
-- (0154): the creator always, anyone else only outside a blocked pair with the creator. So after a
-- block cancels a date, the creator hears `cancelled` and the other member hears nothing, as their
-- read answers not found.
--
-- `meetup_update_audience(meetup)` returns those members' ids, and nothing else: the creator, a
-- date's two conversation participants and every RSVP holder, each kept only while
-- `meetup_visible_to()` would be true for them. Its rule is written out in the function, as
-- `is_blocked_pair()` refuses a member context outside the pair; the change-set test holds the two
-- equal. Server-internal, like `group_update_audience()` (0175):
--   * in a member context (the member API), the acting member must be a party to the meet-up
--     (creator, participant or RSVP holder). Visibility is not required of them: the member whose
--     unblock cancels a date may no longer see it, while its creator must still hear it;
--   * without one, only a login that bypasses row security (the worker, the console's API) or
--     the owner may call it.
--
-- `meetup_pair_cancelled_now(a, b)` returns the ids of the dates between two members that the
-- current transaction cancelled (`cancel_pair_dates()`, 0242, run by `finalize_block()` or
-- `cancel_meetups_for_pair()`): status `cancelled` and `cancelled_at = now()`. That function returns
-- a count only, and after a block the member who acted may no longer read the dates, so the frames
-- start from these ids, as the block's `conversation.closed` frames start from the conversations
-- closed at `now()`. In a member context the caller must be one of the two; otherwise the same rule
-- as above.
-- EXECUTE on both to app_api, app_admin_api and app_worker (guarded; roles.sql repeats it), none to
-- PUBLIC.
--
-- Run notes
--   * Adds two functions; safe to run a second time (CREATE OR REPLACE).
--   * Down: DROP FUNCTION meetup_update_audience(uuid); DROP FUNCTION
--     meetup_pair_cancelled_now(uuid, uuid).

CREATE OR REPLACE FUNCTION meetup_update_audience(p_meetup uuid)
RETURNS TABLE (user_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_actor uuid := app_current_user_id();
  v_parties uuid[];
BEGIN
  IF v_actor IS NULL
     AND NOT (pg_has_role(session_user, current_user, 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x
                          WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT array_agg(DISTINCT u) INTO v_parties FROM (
    SELECT m.created_by AS u FROM meetups m WHERE m.id = p_meetup
    UNION ALL
    SELECT p.user_id FROM meetups m JOIN conversation_participants p
        ON p.conversation_id = m.conversation_id
     WHERE m.id = p_meetup AND m.kind = 'date'
    UNION ALL
    SELECT r.user_id FROM meetup_rsvps r WHERE r.meetup_id = p_meetup) x;
  IF v_actor IS NOT NULL AND NOT (v_actor = ANY (coalesce(v_parties, '{}'))) THEN
    RAISE EXCEPTION 'not a party to the meet-up' USING ERRCODE = '42501';
  END IF;
  -- meetup_visible_to()'s rule, written out: it calls is_blocked_pair(), which refuses a member
  -- context outside the pair, so it cannot be called here for each other member. The creator
  -- always; anyone else outside a live block with the creator, and for a group event only while
  -- an active member of the group (a date's parties are its participants and RSVP holders).
  RETURN QUERY
  SELECT u FROM unnest(coalesce(v_parties, '{}')) u, meetups m
   WHERE m.id = p_meetup
     AND (u = m.created_by
          OR (NOT EXISTS (SELECT 1 FROM blocks b
                           WHERE b.unblocked_at IS NULL
                             AND ((b.blocker_id = m.created_by AND b.blocked_id = u)
                                  OR (b.blocker_id = u AND b.blocked_id = m.created_by)))
              AND (m.kind = 'date'
                   OR EXISTS (SELECT 1 FROM group_members g
                               WHERE g.group_id = m.group_id AND g.user_id = u
                                 AND g.status = 'active'))))
   ORDER BY u;
END $$;
REVOKE ALL ON FUNCTION meetup_update_audience(uuid) FROM PUBLIC;
COMMENT ON FUNCTION meetup_update_audience(uuid) IS
  'Who a meetup.updated frame goes to (P-1365, TRX-1140; TRX-034): the creator, a date''s participants and the RSVP holders that meetup_visible_to() still shows it to, ids only. In a member context the caller must be a party to the meet-up. Server-internal.';

CREATE OR REPLACE FUNCTION meetup_pair_cancelled_now(p_a uuid, p_b uuid)
RETURNS TABLE (meetup_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_actor uuid := app_current_user_id();
BEGIN
  IF v_actor IS NULL
     AND NOT (pg_has_role(session_user, current_user, 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x
                          WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS NOT NULL AND v_actor IS DISTINCT FROM p_a AND v_actor IS DISTINCT FROM p_b THEN
    RAISE EXCEPTION 'not one of the pair' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT m.id FROM meetups m JOIN conversations c ON c.id = m.conversation_id
   WHERE m.kind = 'date'
     AND c.user_a = LEAST(p_a, p_b) AND c.user_b = GREATEST(p_a, p_b)
     AND m.status = 'cancelled' AND m.cancelled_at = now()
   ORDER BY m.id;
END $$;
REVOKE ALL ON FUNCTION meetup_pair_cancelled_now(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION meetup_pair_cancelled_now(uuid, uuid) IS
  'The dates between two members cancelled in the current transaction (cancel_pair_dates(), 0242), ids only, for their meetup.updated frames (P-1365, TRX-1140). In a member context the caller must be one of the two. Server-internal.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION meetup_update_audience(uuid) TO app_api;
    GRANT EXECUTE ON FUNCTION meetup_pair_cancelled_now(uuid, uuid) TO app_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    GRANT EXECUTE ON FUNCTION meetup_update_audience(uuid) TO app_admin_api;
    GRANT EXECUTE ON FUNCTION meetup_pair_cancelled_now(uuid, uuid) TO app_admin_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION meetup_update_audience(uuid) TO app_worker;
    GRANT EXECUTE ON FUNCTION meetup_pair_cancelled_now(uuid, uuid) TO app_worker;
  END IF;
END $$;

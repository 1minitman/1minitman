-- 0150 · MOD-13-DB-followup-group-event-removed-members (P-0551; TRX-336; MOD-13 plan §4.3 rule 19;
-- api-coordinator 15 Dec 2026, from the #537 review). Phase: expand.
-- 0142's meetup_visible() let any RSVP holder read a meet-up. For a group event that kept a member
-- who was removed or banned from the group (or who left it) reading the event's time, venue, who is
-- going and the proposed times, as long as their old RSVP row stood: a banned member could still
-- find the meet-up. From here a group event is read by its creator or by an active member of its
-- group only; an RSVP no longer opens a group event on its own. A date is unchanged: its creator,
-- an RSVP holder, or a participant of its own conversation. Rule 19 (no blocked pair with the
-- creator) still applies to both. The plans say nothing of a member who left keeping the read, so
-- leaving hides it too (coordinator). The member's own RSVP row stays readable to them (0142's
-- `user_id = app_current_user_id()` policy): it names the meet-up's id and their own status only,
-- and the meet-up itself does not come back. The RSVP and proposal policies call this function,
-- so they follow. Staff and jobs are unchanged (BYPASSRLS).
--
-- Run notes
--   * CREATE OR REPLACE keeps the function's owner and grants (roles.sql already grants EXECUTE to
--     app_api); EXECUTE is taken from PUBLIC again all the same.
--   * Every statement is safe to run a second time.

CREATE OR REPLACE FUNCTION meetup_visible(p_meetup uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.meetups m
     WHERE m.id = p_meetup
       AND app_current_user_id() IS NOT NULL
       AND (m.created_by = app_current_user_id()
            OR NOT public.is_blocked_pair(m.created_by, app_current_user_id()))
       AND (m.created_by = app_current_user_id()
            OR (m.kind = 'date' AND (
                  EXISTS (SELECT 1 FROM public.meetup_rsvps r
                           WHERE r.meetup_id = m.id AND r.user_id = app_current_user_id())
                  OR EXISTS (SELECT 1 FROM public.conversation_participants p
                              WHERE p.conversation_id = m.conversation_id
                                AND p.user_id = app_current_user_id())))
            OR (m.kind = 'group' AND EXISTS (
                  SELECT 1 FROM public.group_members g
                   WHERE g.group_id = m.group_id AND g.user_id = app_current_user_id()
                     AND g.status = 'active'))));
$$;
COMMENT ON FUNCTION meetup_visible(uuid) IS
  'P-0543 (TRX-328), P-0551 (TRX-336): whether the calling member may see the meet-up: its creator; a date''s RSVP holder or conversation participant; a group event''s active group member only (an RSVP alone does not open a group event, so a member who left, was removed or was banned no longer sees it); never across a blocked pair (rule 19). Used by the meet-up policies.';
REVOKE ALL ON FUNCTION meetup_visible(uuid) FROM PUBLIC;

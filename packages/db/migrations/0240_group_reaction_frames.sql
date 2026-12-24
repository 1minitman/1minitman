-- 0240 · MOD-12-API-followup-reaction-frames (P-0834; TRX-608; GAP-MOD12-41), as ruled by
-- api-coordinator on 22 Dec 2026. Phase: expand; one function, no table change.
--
-- GAP-MOD12-41: `group.message.reaction` (TRX-034) was never published. A message's reaction
-- counts are per viewer: `group_message_reaction_summary()` (0158) leaves out reactors in a blocked
-- pair with the viewer (rule 19), so one summary from the acting member's view would carry a
-- blocked reactor's count to other members. And `is_blocked_pair()` (0071) refuses a pair that does
-- not include the current member, so the actor's transaction cannot work out another member's view.
--
-- group_reaction_frames(actor, group, message): one row per member the frame goes to, with that
-- member's own counts:
--   * the 0007 actor guard; the actor must be an active member of a group they may read
--     (`group_message_room()`, 0158: 'not found' or 'group role required' otherwise);
--   * the message must be in the group and not deleted, else no rows (nothing to announce);
--   * recipients are `group_message_audience()`'s set (active members not in a blocked pair with
--     the sender, rule 19) without the actor, who has the reaction route's answer;
--   * each recipient's `reactions` is `[{emoji, count}]`, most used first then by emoji, as the
--     summary orders them, counting only reactors not in a blocked pair with that recipient (the
--     blocks test is inlined); no reactor ids and no `mine` (GAP-MOD12-19); '[]' when none is
--     left. The API sends each recipient its own frame.
-- Cost: one row (and one frame) per active member, bounded by the group cap: `groups.max_members`
-- CHECK 2..500 (0001) and the `groups.max_members` key, at most 500 (0017). The query is
-- set-based: the message's reactions once (at most one per member, `idx_gmr_message`), their
-- totals once, and per recipient only the reactors in a live block with them, so the work grows
-- with members + reactions + blocks rather than members x reactions.
--
-- SECURITY DEFINER, search_path pinned, EXECUTE revoked from PUBLIC and granted to the member API
-- only, guarded as CI migrates before the roles exist.
--
-- Safe to run a second time.

CREATE OR REPLACE FUNCTION group_reaction_frames(p_actor uuid, p_group uuid, p_message uuid)
RETURNS TABLE (recipient uuid, reactions jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE v_sender uuid; v_found boolean;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_actor IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM group_message_room(p_actor, p_group);
  SELECT m.sender_id, true INTO v_sender, v_found FROM group_messages m
   WHERE m.group_id = p_group AND m.id = p_message AND m.deleted_at IS NULL;
  IF NOT coalesce(v_found, false) THEN
    RETURN;
  END IF;
  -- Set-based, not one reaction scan per recipient: the totals once, then per recipient the
  -- distinct reactors in a blocked pair with them (a pair blocked both ways counts once).
  RETURN QUERY
  WITH rx AS (
    SELECT r.user_id, r.emoji FROM group_message_reactions r
     WHERE r.group_id = p_group AND r.message_id = p_message),
  totals AS (SELECT x.emoji, count(*)::int AS n FROM rx x GROUP BY x.emoji),
  rcpt AS (
    SELECT gm.user_id FROM group_members gm
     WHERE gm.group_id = p_group AND gm.status = 'active' AND gm.user_id <> p_actor
       AND (v_sender IS NULL
            OR NOT EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
                            AND ((b.blocker_id = v_sender AND b.blocked_id = gm.user_id)
                                 OR (b.blocker_id = gm.user_id AND b.blocked_id = v_sender))))),
  hidden AS (
    SELECT c.user_id AS recipient, x.emoji, count(DISTINCT x.user_id)::int AS k
      FROM rcpt c
      JOIN blocks b ON b.unblocked_at IS NULL
                   AND (b.blocker_id = c.user_id OR b.blocked_id = c.user_id)
      JOIN rx x ON x.user_id = CASE WHEN b.blocker_id = c.user_id THEN b.blocked_id
                                    ELSE b.blocker_id END
     WHERE x.user_id <> c.user_id
     GROUP BY c.user_id, x.emoji)
  SELECT c.user_id,
         coalesce((SELECT jsonb_agg(jsonb_build_object('emoji', t.emoji, 'count', t.n - coalesce(h.k, 0))
                                    ORDER BY t.n - coalesce(h.k, 0) DESC, t.emoji)
                     FROM totals t
                     LEFT JOIN hidden h ON h.recipient = c.user_id AND h.emoji = t.emoji
                    WHERE t.n - coalesce(h.k, 0) > 0),
                  '[]'::jsonb)
    FROM rcpt c;
END $$;
REVOKE ALL ON FUNCTION group_reaction_frames(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION group_reaction_frames(uuid, uuid, uuid) IS
  'P-0834 (TRX-608, GAP-MOD12-41): the group.message.reaction frame for each member of a live message''s audience but the actor, with that member''s own counts (no reactor in a blocked pair with them, rule 19; no ids, GAP-MOD12-19). Bounded by the group cap (500).';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION group_reaction_frames(uuid, uuid, uuid) TO app_api;
  END IF;
END $$;

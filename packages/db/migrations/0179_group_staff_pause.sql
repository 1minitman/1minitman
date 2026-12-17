-- 0179 · MOD-12-API-09 (P-0584; TRX-369; api-coordinator 16 Dec 2026, on reviewer-agent's
-- finding on #578).
-- Phase: expand.
--
-- A staff pause the owner cannot lift. 0175's update_group() let the owner set a paused group
-- active, with nothing to tell a staff pause (A18, `POST /admin/v1/groups/{id}/pause`) from the
-- owner's own.
--
-- 1. groups.paused_by_admin: the admin who paused the group, NULL otherwise. The admin API sets it
--    on an A18 pause and clears it on every other A18 move (resume, remove, approve). No app role
--    but app_admin_api writes groups directly; members change a group only through the definers.
-- 2. update_group(): re-created from 0175 with one check more. While paused_by_admin is set, an
--    owner status change or rename raises 'paused by staff' (55000; the API's 409 illegal_state).
--    An owner's own pause (marker NULL) stays the owner's to lift. Grants and owner are kept
--    (CREATE OR REPLACE).

-- ---------------------------------------------------------------------------------------------
-- 1. groups.paused_by_admin
-- ---------------------------------------------------------------------------------------------
ALTER TABLE groups ADD COLUMN IF NOT EXISTS paused_by_admin uuid REFERENCES admin_users (id);
COMMENT ON COLUMN groups.paused_by_admin IS
  'The admin whose A18 pause holds the group (P-0584, TRX-369); NULL for an owner pause or none. Only staff lift it.';

-- ---------------------------------------------------------------------------------------------
-- 2. update_group()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_group(p_owner uuid, p_group uuid, p_expected text, p_changes jsonb)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE g groups; v_status group_status_t; v_renamed boolean;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_owner IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF group_manage_room(p_owner, p_group) <> 'owner' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF ((extract(epoch FROM g.updated_at) * 1000000)::bigint)::text IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = '40001';
  END IF;
  IF p_changes ? 'status' THEN
    v_status := (p_changes->>'status')::group_status_t;
    IF v_status NOT IN ('active', 'paused')
       OR (g.status NOT IN ('active', 'paused') AND v_status IS DISTINCT FROM g.status) THEN
      RAISE EXCEPTION 'illegal state' USING ERRCODE = '55000';
    END IF;
  END IF;
  IF p_changes ? 'rules' AND jsonb_array_length(p_changes->'rules') > 5 THEN
    RAISE EXCEPTION 'too many rules' USING ERRCODE = '22023';
  END IF;
  v_renamed := p_changes ? 'name' AND (p_changes->>'name') IS DISTINCT FROM g.name;
  -- 0179: a pause staff set (A18) is lifted by staff only. While it stands, the owner may not
  -- change the status, nor rename (a new name goes back to review, out of the pause).
  IF g.paused_by_admin IS NOT NULL
     AND (v_renamed OR (p_changes ? 'status' AND v_status IS DISTINCT FROM g.status)) THEN
    RAISE EXCEPTION 'paused by staff' USING ERRCODE = '55000';
  END IF;
  UPDATE groups x SET
    name        = CASE WHEN p_changes ? 'name' THEN p_changes->>'name' ELSE x.name END,
    description = CASE WHEN p_changes ? 'description' THEN p_changes->>'description' ELSE x.description END,
    topic       = CASE WHEN p_changes ? 'topic' THEN p_changes->>'topic' ELSE x.topic END,
    icon_key    = CASE WHEN p_changes ? 'icon_key' THEN p_changes->>'icon_key' ELSE x.icon_key END,
    join_rule   = CASE WHEN p_changes ? 'join_rule' THEN (p_changes->>'join_rule')::group_join_rule_t ELSE x.join_rule END,
    post_rule   = CASE WHEN p_changes ? 'post_rule' THEN (p_changes->>'post_rule')::group_post_rule_t ELSE x.post_rule END,
    -- Rule 18: a new name goes back to review, the old review note cleared.
    status      = CASE WHEN v_renamed THEN 'pending_review'
                       WHEN p_changes ? 'status' THEN v_status ELSE x.status END,
    review_note_key     = CASE WHEN v_renamed THEN NULL ELSE x.review_note_key END,
    rename_requested_at = CASE WHEN v_renamed THEN NULL ELSE x.rename_requested_at END
   WHERE x.id = p_group
  RETURNING * INTO g;
  IF p_changes ? 'rules' THEN
    DELETE FROM group_rules WHERE group_id = p_group;
    INSERT INTO group_rules (group_id, position, text)
    SELECT p_group, r.position::smallint, r.text
      FROM jsonb_array_elements_text(p_changes->'rules') WITH ORDINALITY AS r(text, position);
  END IF;
  -- The version as the row stands now, after every write above.
  SELECT * INTO g FROM groups WHERE id = p_group;
  RETURN ((extract(epoch FROM g.updated_at) * 1000000)::bigint)::text;
END $$;
REVOKE ALL ON FUNCTION update_group(uuid, uuid, text, jsonb) FROM PUBLIC;
COMMENT ON FUNCTION update_group(uuid, uuid, text, jsonb) IS
  'The owner edits a group (P-0580, TRX-365; rule 18; 0179): If-Match on updated_at in microseconds; status active/paused only; a new name returns the group to review and clears the review note; a staff pause (paused_by_admin) refuses status changes and renames.';

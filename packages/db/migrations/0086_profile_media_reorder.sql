-- 0086 · MOD-04-DB-followup-media-reorder (P-0469; TRX-259; closes GAP-MOD04-19): the member's
-- writes to profile_media go through three definer functions that keep each slot's hide. Phase:
-- expand. Three functions are added; 0077's member INSERT and DELETE policies on profile_media
-- are dropped, and (in roles/roles.sql) app_api loses INSERT and DELETE on the table.
--
-- Why. The member store rewrote a kind's slots by deleting and re-inserting them and carried
-- hidden_reason and hidden_until across in application code. Under 0077 the member held INSERT
-- and DELETE on profile_media for that, and a row policy cannot compare a row's old and new
-- values, so the database did not stop a member write from clearing a hide set by moderation, a
-- lapsed plan (plan_lapsed) or an open upgrade (pending_upgrade). Now the hide is read from the
-- stored row inside the function and is never an argument.
--
-- 1. reorder_profile_media(p_member uuid, p_kind media_kind_t, p_ids uuid[], p_main uuid)
--    p_ids must be exactly the member's current slots of p_kind, each once. The kind's rows are
--    locked, taken out and put back at positions 1..n in the order of p_ids, each keeping its
--    hidden_reason, hidden_until and created_at; is_main is true for p_main alone.
--    `uq_profile_media_slot` is a unique index (it cannot be deferred) and the position CHECK
--    (1-20) leaves no spare range to move through, so the rows are deleted and re-inserted in one
--    call, as the store did before.
--    p_main, when given, must be a photo slot of the list, first in it and not hidden (the
--    baseline CHECK on is_main); when null, the kind must hold no main photo (the main photo
--    always stays: it moves only to another photo).
-- 2. append_profile_media(p_member uuid, p_media uuid) puts one of the member's own photo or
--    clip assets in the next position of its kind (never main). The asset must not be deleted,
--    and must be past quarantine and not rejected or deleted (status processing, active or
--    hidden). The slot's hide comes from the asset, never from the caller: an asset hidden by
--    moderation (media_assets.status 'hidden', rule 18) comes back as a 'moderation' hide, any
--    other asset with no hide. No member action sets a hide.
-- 3. remove_profile_media(p_member uuid, p_media uuid) deletes one of the member's own slots,
--    hidden or not, except the main photo (PM1: it cannot be deleted until another replaces it).
--    A member may always take their own media off their profile; a hidden slot's moderation
--    record stays in moderation_cases, moderation_actions and media_assets.status.
--    The positions are closed up by a reorder of the rest, as before.
--
-- Each function is SECURITY DEFINER with search_path pinned and runs the 0007 actor guard first:
-- with a member context (app.user_id) p_member must be that member; with none, only a BYPASSRLS
-- login or the owner may call it. EXECUTE is revoked from PUBLIC and granted to app_api alone
-- (roles/roles.sql). The worker and the console write profile_media as BYPASSRLS roles with their
-- table grants and are unaffected.
--
-- Refusals (SQLSTATE, message):
--   42501 'actor mismatch'                 p_member is not the acting member (0007 guard)
--   42501 'member context required'        no member context and not BYPASSRLS or owner (0007)
--   MP001 'not the slots of the kind'      p_ids adds, drops, repeats or names a foreign id
--   MP002 'main not in the list'           p_main is not one of p_ids
--   MP003 'main is a photo'                p_main given for a kind other than photo
--   MP004 'main not first'                 p_main is not p_ids[1]
--   MP005 'main is hidden'                 the p_main slot holds a hide
--   MP006 'main photo stays'               p_main null while the kind holds a main photo
--   MP010 'not the member''s media'        append: no asset of p_member with that id
--   MP011 'not slotted media'              append: the asset is neither a photo nor a clip
--   MP012 'media not ready for a slot'     append: deleted, in quarantine, rejected or deleted
--   MP013 'already in a slot'              append: the asset holds a slot
--   MP014 'no free position'               append: the kind's positions are full (20)
--   MP020 'no such slot'                   remove: p_member holds no slot of that media
--   MP021 'main photo stays'               remove: the slot is the main photo
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grants and the INSERT and DELETE
--     revoke on profile_media live there and are applied on every run.
--   * Every statement is safe to run a second time.

CREATE OR REPLACE FUNCTION reorder_profile_media(p_member uuid, p_kind media_kind_t, p_ids uuid[],
                                                 p_main uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_rows profile_media[]; v_have int; v_matched int;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- The kind's rows as stored, locked to the end of the transaction.
  PERFORM 1 FROM profile_media WHERE user_id = p_member AND kind = p_kind FOR UPDATE;
  SELECT array_agg(pm), count(*) INTO v_rows, v_have
    FROM profile_media pm WHERE pm.user_id = p_member AND pm.kind = p_kind;
  -- Exactly the current slots, each once: as many ids as slots, and every slot among them.
  SELECT count(*) INTO v_matched FROM unnest(v_rows) r WHERE r.media_id = ANY(p_ids);
  IF coalesce(cardinality(p_ids), 0) <> v_have OR v_matched <> v_have THEN
    RAISE EXCEPTION 'not the slots of the kind' USING ERRCODE = 'MP001';
  END IF;
  IF p_main IS NOT NULL THEN
    IF NOT (p_main = ANY(p_ids)) THEN
      RAISE EXCEPTION 'main not in the list' USING ERRCODE = 'MP002';
    END IF;
    IF p_kind <> 'photo' THEN
      RAISE EXCEPTION 'main is a photo' USING ERRCODE = 'MP003';
    END IF;
    IF p_ids[array_lower(p_ids, 1)] <> p_main THEN
      RAISE EXCEPTION 'main not first' USING ERRCODE = 'MP004';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(v_rows) r WHERE r.media_id = p_main AND r.hidden_reason IS NOT NULL) THEN
      RAISE EXCEPTION 'main is hidden' USING ERRCODE = 'MP005';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM unnest(v_rows) r WHERE r.is_main) THEN
    RAISE EXCEPTION 'main photo stays' USING ERRCODE = 'MP006';
  END IF;
  DELETE FROM profile_media WHERE user_id = p_member AND kind = p_kind;
  -- Each row back at its new position with the hide and creation time it was stored with.
  INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason,
                             hidden_until, created_at)
  SELECT p_member, r.media_id, p_kind, o.ord, (r.media_id = p_main) IS TRUE, r.hidden_reason,
         r.hidden_until, r.created_at
    FROM unnest(v_rows) r
    JOIN unnest(p_ids) WITH ORDINALITY AS o(id, ord) ON o.id = r.media_id;
END $$;
COMMENT ON FUNCTION reorder_profile_media(uuid, media_kind_t, uuid[], uuid) IS 'Rewrites the positions of one kind of p_member''s profile_media to 1..n in the order of p_ids (exactly the kind''s current slots), keeping each row''s hidden_reason, hidden_until and created_at from the stored row; p_main (a shown photo, first) is the main photo. 0007 actor guard. Migration 0086 (TRX-259).';
REVOKE ALL ON FUNCTION reorder_profile_media(uuid, media_kind_t, uuid[], uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION append_profile_media(p_member uuid, p_media uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a media_assets%ROWTYPE; v_next int;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO a FROM media_assets WHERE id = p_media AND user_id = p_member;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not the member''s media' USING ERRCODE = 'MP010';
  END IF;
  IF a.kind NOT IN ('photo', 'clip') THEN
    RAISE EXCEPTION 'not slotted media' USING ERRCODE = 'MP011';
  END IF;
  IF a.deleted_at IS NOT NULL OR a.status NOT IN ('processing', 'active', 'hidden') THEN
    RAISE EXCEPTION 'media not ready for a slot' USING ERRCODE = 'MP012';
  END IF;
  IF EXISTS (SELECT 1 FROM profile_media WHERE user_id = p_member AND media_id = p_media) THEN
    RAISE EXCEPTION 'already in a slot' USING ERRCODE = 'MP013';
  END IF;
  SELECT coalesce(max(position), 0) + 1 INTO v_next
    FROM profile_media WHERE user_id = p_member AND kind = a.kind;
  IF v_next > 20 THEN
    RAISE EXCEPTION 'no free position' USING ERRCODE = 'MP014';
  END IF;
  INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason)
  VALUES (p_member, p_media, a.kind, v_next, false,
          CASE WHEN a.status = 'hidden' THEN 'moderation' END);
END $$;
COMMENT ON FUNCTION append_profile_media(uuid, uuid) IS 'Puts one of p_member''s own photo or clip assets (not deleted; processing, active or hidden) in the next position of its kind, never main; an asset hidden by moderation comes back with a moderation hide, otherwise none. 0007 actor guard. Migration 0086 (TRX-259).';
REVOKE ALL ON FUNCTION append_profile_media(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION remove_profile_media(p_member uuid, p_media uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_main boolean;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT is_main INTO v_main FROM profile_media
   WHERE user_id = p_member AND media_id = p_media FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such slot' USING ERRCODE = 'MP020';
  END IF;
  IF v_main THEN
    RAISE EXCEPTION 'main photo stays' USING ERRCODE = 'MP021';
  END IF;
  DELETE FROM profile_media WHERE user_id = p_member AND media_id = p_media;
END $$;
COMMENT ON FUNCTION remove_profile_media(uuid, uuid) IS 'Deletes one of p_member''s own profile_media slots, hidden or not, except the main photo. 0007 actor guard. Migration 0086 (TRX-259).';
REVOKE ALL ON FUNCTION remove_profile_media(uuid, uuid) FROM PUBLIC;

-- The member writes profile_media only through the three functions above: 0077's member insert
-- and delete policies go (the read policies stay), and roles/roles.sql takes INSERT and DELETE
-- from app_api.
DROP POLICY IF EXISTS profile_media_own_add ON profile_media;
DROP POLICY IF EXISTS profile_media_own_remove ON profile_media;

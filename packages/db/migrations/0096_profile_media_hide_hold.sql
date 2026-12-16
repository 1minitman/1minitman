-- 0096 · MOD-04-API-followup-media-hide-reorder (P-0478; TRX-272; closes GAP-MOD04-21,
-- coordinator 13 Dec 2026): slot hides hold across every member write. Phase: expand. One table
-- is added; the three 0086 slot functions are redefined.
--
-- 1. The member's media lock in the database. Every member slot write and every console decision
--    already holds the member's media lock (`pg_advisory_xact_lock(hashtextextended('media:' ||
--    member, 0))`, the member store's `inTransaction` and the moderation store's `lockMemberMedia`)
--    before any row lock, so a console hide never interleaves with a member reorder. The three
--    slot functions now take the same lock themselves, straight after the actor guard and before
--    any row read, so a caller that forgets it still waits; the lock is re-entrant inside one
--    transaction, so the stores' own call costs nothing more.
-- 2. A plan hide survives delete and restore. A slot hidden because a plan lapsed (`plan_lapsed`,
--    BL6) or an upgrade is open (`pending_upgrade`, TRX-068) lost its hide when the member removed
--    it and added the photo back inside the undo window: append_profile_media derives a hide only
--    from the asset (moderation). remove_profile_media now records such a slot's hide in
--    `profile_media_removed_hides`, and append_profile_media puts it back on the new slot and
--    clears the record. A moderation hide from the asset still comes first (one reason per slot).
--    A plan_lapsed slot whose hidden_until has passed was due for deletion (BL6: hidden 90 days,
--    then deleted), so it is not added back (MP015). The table is written only by these functions:
--    no member policy, and no grant to app_api or app_admin_api (roles.sql); the worker may read
--    and purge it. Rows go with their asset or member (ON DELETE CASCADE).
--
-- Refusals added (SQLSTATE, message):
--   MP015 'slot hide expired'   append: the photo's recorded plan hide ran past its hidden_until
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the table's grants live there.
--   * Every statement is safe to run a second time.

CREATE TABLE IF NOT EXISTS profile_media_removed_hides (
  media_id      uuid PRIMARY KEY REFERENCES media_assets(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hidden_reason text NOT NULL CHECK (hidden_reason IN ('plan_lapsed', 'pending_upgrade')),
  hidden_until  timestamptz,
  removed_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_profile_media_removed_hides_user ON profile_media_removed_hides (user_id);
COMMENT ON TABLE profile_media_removed_hides IS 'The plan hide (plan_lapsed, pending_upgrade) of a profile_media slot its member removed, kept so the slot comes back hidden when the photo is added again (GAP-MOD04-21). Written only by remove_profile_media and append_profile_media; user_id owns media_id (checked by the writer). Migration 0096 (TRX-272). PII: none beyond the ids.';
ALTER TABLE profile_media_removed_hides ENABLE ROW LEVEL SECURITY;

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
  -- The member's media lock, before any row is read (0096).
  PERFORM pg_advisory_xact_lock(hashtextextended('media:' || p_member::text, 0));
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
COMMENT ON FUNCTION reorder_profile_media(uuid, media_kind_t, uuid[], uuid) IS 'Rewrites the positions of one kind of p_member''s profile_media to 1..n in the order of p_ids (exactly the kind''s current slots), keeping each row''s hidden_reason, hidden_until and created_at from the stored row; p_main (a shown photo, first) is the main photo. Holds the member''s media lock. 0007 actor guard. Migrations 0086 (TRX-259) and 0096 (TRX-272).';
REVOKE ALL ON FUNCTION reorder_profile_media(uuid, media_kind_t, uuid[], uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION append_profile_media(p_member uuid, p_media uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a media_assets%ROWTYPE; v_next int; h profile_media_removed_hides%ROWTYPE;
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
  -- The member's media lock, before any row is read (0096).
  PERFORM pg_advisory_xact_lock(hashtextextended('media:' || p_member::text, 0));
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
  -- The plan hide the slot had when the member removed it (0096).
  SELECT * INTO h FROM profile_media_removed_hides WHERE media_id = p_media AND user_id = p_member;
  IF FOUND AND h.hidden_until IS NOT NULL AND h.hidden_until <= now() THEN
    RAISE EXCEPTION 'slot hide expired' USING ERRCODE = 'MP015';
  END IF;
  DELETE FROM profile_media_removed_hides WHERE media_id = p_media AND user_id = p_member;
  INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason, hidden_until)
  VALUES (p_member, p_media, a.kind, v_next, false,
          CASE WHEN a.status = 'hidden' THEN 'moderation' ELSE h.hidden_reason END,
          CASE WHEN a.status = 'hidden' THEN NULL ELSE h.hidden_until END);
END $$;
COMMENT ON FUNCTION append_profile_media(uuid, uuid) IS 'Puts one of p_member''s own photo or clip assets (not deleted; processing, active or hidden) in the next position of its kind, never main; an asset hidden by moderation comes back with a moderation hide, otherwise with the plan hide recorded when the member removed it (refused once that hide''s hidden_until has passed), otherwise none. Holds the member''s media lock. 0007 actor guard. Migrations 0086 (TRX-259) and 0096 (TRX-272).';
REVOKE ALL ON FUNCTION append_profile_media(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION remove_profile_media(p_member uuid, p_media uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s profile_media%ROWTYPE;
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
  -- The member's media lock, before any row is read (0096).
  PERFORM pg_advisory_xact_lock(hashtextextended('media:' || p_member::text, 0));
  SELECT * INTO s FROM profile_media
   WHERE user_id = p_member AND media_id = p_media FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such slot' USING ERRCODE = 'MP020';
  END IF;
  IF s.is_main THEN
    RAISE EXCEPTION 'main photo stays' USING ERRCODE = 'MP021';
  END IF;
  -- A plan hide is kept for the photo's return (0096); the asset must be the member's own.
  IF s.hidden_reason IN ('plan_lapsed', 'pending_upgrade') THEN
    INSERT INTO profile_media_removed_hides (media_id, user_id, hidden_reason, hidden_until)
    SELECT m.id, p_member, s.hidden_reason, s.hidden_until
      FROM media_assets m WHERE m.id = p_media AND m.user_id = p_member
    ON CONFLICT (media_id) DO UPDATE
      SET hidden_reason = EXCLUDED.hidden_reason, hidden_until = EXCLUDED.hidden_until,
          removed_at = now()
      WHERE profile_media_removed_hides.user_id = EXCLUDED.user_id;
  END IF;
  DELETE FROM profile_media WHERE user_id = p_member AND media_id = p_media;
END $$;
COMMENT ON FUNCTION remove_profile_media(uuid, uuid) IS 'Deletes one of p_member''s own profile_media slots, hidden or not, except the main photo; a plan hide (plan_lapsed, pending_upgrade) is recorded in profile_media_removed_hides for the photo''s return. Holds the member''s media lock. 0007 actor guard. Migrations 0086 (TRX-259) and 0096 (TRX-272).';
REVOKE ALL ON FUNCTION remove_profile_media(uuid, uuid) FROM PUBLIC;

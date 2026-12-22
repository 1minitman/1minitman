-- 0230 · MOD-08-API-followup-chat-media-signer (P-0809; TRX-584; GAP-MOD08-25, GAP-MOD08-55), as
-- ruled by api-coordinator on 21 Dec 2026. Phase: expand; one function, no table change.
--
-- Since 0077 the member API reads only its own `media_assets` rows and the shown profile media of
-- others, so it cannot read the renditions of a partner's chat attachment or intro voice note
-- (GAP-MOD08-55). The ruling there: do not widen 0077's policies; add a guarded definer that
-- answers the renditions of an attachment only to a member who may see it.
--
-- chat_media_variants(member, media[]): for each asked id the member may see, its owner and its
-- `variants` (the keys `media.process` wrote; the API signs only those, never `storage_key`):
--   * the 0007 actor guard;
--   * the asset is a messaging kind (`chat_image`, `chat_voice`, `voice_intro`), `active`,
--     moderation `approved` and not deleted;
--   * never across a block either way (Q3): an asset of another member blocked with the caller
--     is left out, whatever the message;
--   * and it is either attached to a message, not deleted and sent by the asset's owner, in a
--     conversation the caller takes part in and has not hidden; or it is the asset's owner's
--     voice note in an intro session of the caller.
-- An id not answered is one the caller may not see (or that does not exist): the API signs null.
-- SECURITY DEFINER, search_path pinned, EXECUTE revoked from PUBLIC and granted to the member API
-- only, guarded as CI migrates before the roles exist.
--
-- Safe to run a second time.

CREATE OR REPLACE FUNCTION chat_media_variants(p_member uuid, p_media uuid[])
RETURNS TABLE (media_id uuid, user_id uuid, variants jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT a.id, a.user_id, a.variants
    FROM public.media_assets a
   WHERE a.id = ANY (p_media)
     AND a.kind IN ('chat_image', 'chat_voice', 'voice_intro')
     AND a.status = 'active'
     AND a.moderation_status = 'approved'
     AND a.deleted_at IS NULL
     AND (a.user_id = p_member OR NOT is_blocked_pair(p_member, a.user_id))
     AND (EXISTS (SELECT 1
                    FROM public.message_attachments ma
                    JOIN public.messages m
                      ON m.conversation_id = ma.conversation_id AND m.id = ma.message_id
                     AND m.created_at = ma.message_created_at
                    JOIN public.conversation_participants cp
                      ON cp.conversation_id = ma.conversation_id
                   WHERE ma.media_id = a.id
                     AND m.sender_id = a.user_id
                     AND m.deleted_at IS NULL
                     AND cp.user_id = p_member
                     AND cp.hidden_at IS NULL)
          OR EXISTS (SELECT 1
                       FROM public.intro_messages im
                       JOIN public.intro_sessions s ON s.id = im.intro_session_id
                      WHERE im.media_id = a.id
                        AND im.sender_id = a.user_id
                        AND p_member IN (s.user_a, s.user_b)));
END;
$$;
REVOKE ALL ON FUNCTION chat_media_variants(uuid, uuid[]) FROM PUBLIC;
COMMENT ON FUNCTION chat_media_variants(uuid, uuid[]) IS
  'P-0809 (TRX-584, GAP-MOD08-55): the renditions of chat attachments and intro voice notes the member may see: a messaging kind, active, approved, not deleted, never across a block, attached by its owner to a live message of a conversation the member takes part in and has not hidden, or its owner''s voice note in an intro session of the member.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION chat_media_variants(uuid, uuid[]) TO app_api;
  END IF;
END $$;

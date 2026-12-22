-- 0247 · MOD-08-API-followup-media-not-ready (P-0862; TRX-636; GAP-MOD08-67), as ruled by
-- api-coordinator on 22 Dec 2026. Phase: expand; one function replaced, no table change.
--
-- MessageAttachment gains `duration_ms` (voice) and `url_expires_at`, as IntroMessage has. The
-- member API cannot read a partner's chat_voice row since 0077, so chat_media_variants() (0230,
-- its only definition) answers the duration too: a fourth output column, duration_ms, the asset's
-- duration for a voice kind (chat_voice, voice_intro) and NULL for an image. The return type
-- changes, which CREATE OR REPLACE cannot do, so the function is dropped and created again.
-- Dependencies checked (22 Dec 2026): no view, rule or other migration's function references
-- chat_media_variants; only the member API calls it (apps/api messaging chat-media.ts).
--
-- Diff against 0230's body: the RETURNS TABLE gains `duration_ms integer`, and the SELECT list
-- gains the CASE for it. The 0007 actor guard, the visibility rules (a messaging kind, active,
-- approved, not deleted, never across a block, a live message of a conversation the member
-- takes part in and has not hidden, or the owner's voice note in the member's intro session),
-- SECURITY DEFINER, the pinned search_path, STABLE, REVOKE FROM PUBLIC and the app_api-only grant
-- (roles.sql) are unchanged.
--
-- Safe to run a second time.

DROP FUNCTION IF EXISTS chat_media_variants(uuid, uuid[]);

CREATE FUNCTION chat_media_variants(p_member uuid, p_media uuid[])
RETURNS TABLE (media_id uuid, user_id uuid, variants jsonb, duration_ms integer)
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
  SELECT a.id, a.user_id, a.variants,
         CASE WHEN a.kind IN ('chat_voice', 'voice_intro') THEN a.duration_ms END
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
  'P-0809 (TRX-584, GAP-MOD08-55) and P-0862 (TRX-636, GAP-MOD08-67): the renditions, and a voice note''s duration, of chat attachments and intro voice notes the member may see: a messaging kind, active, approved, not deleted, never across a block, attached by its owner to a live message of a conversation the member takes part in and has not hidden, or its owner''s voice note in an intro session of the member.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION chat_media_variants(uuid, uuid[]) TO app_api;
  END IF;
END $$;

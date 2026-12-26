-- 0318 · Member and CMS media lifecycle (P-1054; TRX-830; survey rows M1–M5, M9, M10 stage 1), as
-- planned with api-coordinator on 26 Dec 2026 (rulings of the same day). Phase: expand; columns and
-- CHECKs on media_assets, four config keys, four functions replaced (no table rewrite, no signature
-- or return type changed, so every grant stands).
--
-- 1. media_assets gains:
--    * raw_deleted_at (M1): when the raw upload left the quarantine bucket. `media.process` deletes
--      it once the asset settles (active, rejected, waiting for a person or failed), and the
--      media part of retention.purge sweeps what is left; an upload whose member is under a legal
--      hold keeps its raw file (ruling 2).
--    * purge_reason (M2, M3, M4): why the asset is to be purged although no member deleted it, with
--      `purge_after` as the date: pipeline_rejected and moderation_rejected / moderation_hidden
--      (media.moderation_purge_days), face_no_match (media.face_no_match_purge_days),
--      pipeline_failed (media.soft_delete_days, DB-06 §5's soft-deleted media), chat_released (at
--      once: DB-06 §5 "messages and attachments ... deleted on unmatch"). An approval clears it.
--      ck_media_assets_purge_reason names the six; ck_media_assets_purge_reason_date keeps a date
--      with every reason. The existing idx_media_purge (purge_after) serves the new purge pass.
--    * process_attempts, next_process_at and process_error (M4): `media.process` claims an attempt
--      before it reads the file, waits `media.process.retry_minutes` (doubled each time) before the
--      next, and after `media.process.max_attempts` turns the asset `failed` (0317) with a short code
--      (never a file name) and one `job.failed` alert.
-- 2. Keys, server-only, group presence (as every media.% key, 0062):
--    * media.moderation_purge_days = 180 (1..730) and media.face_no_match_purge_days = 30 (1..365):
--      1MM-DB-06 §5 is silent on rejected, hidden and unmatched media, so the periods are proposals
--      set by the owner and counsel, to be confirmed (coordinator ruling 1, 26 Dec 2026);
--    * media.process.max_attempts = 3 (1..10) and media.process.retry_minutes = 5 (1..1440).
-- 3. purge_messages(int) (M3), from 0238's body: before pass a deletes a batch of messages it marks
--    the chat media attached to them `chat_released` (purge_after now), and pass b does the same
--    for the media of messages deleted chat.deleted_erase_days ago, in both cases only where no
--    other kept message still carries the asset (one asset may sit on several messages) and never
--    for a held message (message_purge_held). The media part of retention.purge then deletes the
--    objects and the row, respecting its own holds; the attachment rows go with the asset
--    (ON DELETE CASCADE). The result's columns are unchanged.
-- 4. content_drop_unusable_media(text, jsonb) (from 0255) and content_live_export(text) (from
--    0292) (M9, ruling 3): a public-site video publishes only once sanitised (renditions made); the
--    export leaves out a video without renditions, and a page's or article's image fields that name
--    one become null. Documents (PDFs, investor documents included) are unchanged.
-- 5. open_investor_grant(sha256_hash) (from 0291) (M10 stage 1): a file that is archived or whose
--    licence or consent expired is `expired`, as a revoked grant is.
--
-- Run notes
--   * Safe on a live database: nullable columns and a column with a constant default (no rewrite);
--     the CHECKs hold for every existing row (all new columns are NULL or 0).
--   * Run after 0317 (the 'failed' value is only used by the worker).
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new rows (as for 0007).
--   * Safe to run a second time.
--   * No statement names a role outside the guarded grants: roles.sql already grants EXECUTE on the
--     four functions (purge_messages to app_worker; open_investor_grant and content_live_export to
--     app_api), and the worker reads and writes media_assets through its table grant.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: restore 0238's purge_messages, 0255's content_drop_unusable_media, 0292's
--     content_live_export and 0291's open_investor_grant; DELETE FROM remote_config WHERE key IN
--     the four keys; ALTER TABLE media_assets DROP the five columns and their constraints.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE media_assets
  ADD COLUMN IF NOT EXISTS raw_deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS purge_reason text,
  ADD COLUMN IF NOT EXISTS process_attempts smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_process_at timestamptz,
  ADD COLUMN IF NOT EXISTS process_error text;

ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS ck_media_assets_purge_reason;
ALTER TABLE media_assets ADD CONSTRAINT ck_media_assets_purge_reason
  CHECK (purge_reason IS NULL OR purge_reason IN ('pipeline_rejected', 'moderation_rejected',
         'moderation_hidden', 'face_no_match', 'chat_released', 'pipeline_failed'));
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS ck_media_assets_purge_reason_date;
ALTER TABLE media_assets ADD CONSTRAINT ck_media_assets_purge_reason_date
  CHECK (purge_reason IS NULL OR purge_after IS NOT NULL);
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS ck_media_assets_process_attempts;
ALTER TABLE media_assets ADD CONSTRAINT ck_media_assets_process_attempts
  CHECK (process_attempts >= 0);
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS ck_media_assets_process_error;
ALTER TABLE media_assets ADD CONSTRAINT ck_media_assets_process_error
  CHECK (process_error IS NULL OR process_error ~ '^[a-z_]{1,40}$');

COMMENT ON COLUMN media_assets.raw_deleted_at IS
  'When the raw upload (EXIF and GPS intact) left the quarantine bucket: media.process deletes it once the asset settles, retention.purge sweeps what is left; kept while the member is under a legal hold. P-1054 (TRX-830, M1), migration 0318.';
COMMENT ON COLUMN media_assets.purge_reason IS
  'Why the asset is purged at purge_after although the member did not delete it: pipeline_rejected, moderation_rejected, moderation_hidden, face_no_match, pipeline_failed, chat_released. An approval clears it; retention.purge keeps held assets. P-1054 (TRX-830, M2-M4), migration 0318.';
COMMENT ON COLUMN media_assets.process_attempts IS
  'media.process attempts so far; at media.process.max_attempts the asset turns failed. P-1054 (TRX-830, M4), migration 0318.';
COMMENT ON COLUMN media_assets.next_process_at IS
  'media.process waits until then before the next attempt (media.process.retry_minutes, doubled each time). P-1054 (TRX-830, M4), migration 0318.';
COMMENT ON COLUMN media_assets.process_error IS
  'The last media.process failure as a short code (object_missing, provider_unavailable, blurred_invalid, process_failed), never a file name. P-1054 (TRX-830, M4), migration 0318.';

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('media.moderation_purge_days', '180', 'int',
   'Days after a rejection (by the pipeline or a moderator) or a moderator''s hide that the media is purged, unless held. 1MM-DB-06 is silent: set by the owner and counsel; to be confirmed',
   false, 'TRX-830; P-1054', 1, 730, 'days', 'presence'),
  ('media.face_no_match_purge_days', '30', 'int',
   'Days after a face that did not match that the upload is purged, unless the member asked for a review or it is held. 1MM-DB-06 is silent: set by the owner and counsel; to be confirmed',
   false, 'TRX-830; P-1054', 1, 365, 'days', 'presence'),
  ('media.process.max_attempts', '3', 'int',
   'Attempts media.process makes at an upload before it is failed and the console alerted once',
   false, 'TRX-830; P-1054', 1, 10, 'attempts', 'presence'),
  ('media.process.retry_minutes', '5', 'int',
   'Minutes media.process waits after a failed attempt before the next; doubled after each',
   false, 'TRX-830; P-1054', 1, 1440, 'minutes', 'presence')
ON CONFLICT (key) DO NOTHING;

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION purge_messages(p_batch int)
RETURNS TABLE (o_deleted int, o_erased int, o_held int, o_client_ids int, o_failures int, o_off int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_closed jsonb := (SELECT value FROM remote_config WHERE key = 'chat.closed_purge_days');
  v_erase jsonb := (SELECT value FROM remote_config WHERE key = 'chat.deleted_erase_days');
  v_ids jsonb := (SELECT value FROM remote_config WHERE key = 'chat.client_ids_retention_days');
  v_fail jsonb := (SELECT value FROM remote_config WHERE key = 'chat.failures_retention_days');
  v_deleted int := 0;
  v_erased int := 0;
  v_held int := 0;
  v_client int := 0;
  v_failures int := 0;
  v_off int := 0;
  v_held_part int;
  v_touched uuid[];
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'batch out of range' USING ERRCODE = '22023';
  END IF;

  -- a. Messages of conversations closed long enough ago.
  IF v_closed IS NULL OR jsonb_typeof(v_closed) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    WITH due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.state = 'closed'
         AND c.closed_at <= now() - make_interval(days => (v_closed #>> '{}')::int)
         AND NOT message_purge_held(m.conversation_id, m.id)
       LIMIT p_batch
         FOR UPDATE OF m SKIP LOCKED
    ), released AS (
      -- 0318 (M3): the chat media attached to these messages is released for the media purge,
      -- unless a message kept by this batch (another conversation's, a held one) still carries it.
      UPDATE media_assets a
         SET purge_reason = 'chat_released', purge_after = LEAST(a.purge_after, now())
       WHERE a.kind IN ('chat_image', 'chat_voice')
         AND a.id IN (SELECT ma.media_id FROM message_attachments ma
                        JOIN due d ON d.conversation_id = ma.conversation_id AND d.id = ma.message_id
                                  AND d.created_at = ma.message_created_at)
         AND NOT EXISTS (SELECT 1 FROM message_attachments o
                          WHERE o.media_id = a.id
                            AND NOT EXISTS (SELECT 1 FROM due d
                                             WHERE d.conversation_id = o.conversation_id
                                               AND d.id = o.message_id
                                               AND d.created_at = o.message_created_at))
      RETURNING 1
    ), gone AS (
      DELETE FROM messages x USING due
       WHERE x.conversation_id = due.conversation_id AND x.id = due.id AND x.created_at = due.created_at
      RETURNING x.conversation_id
    )
    SELECT count(*), coalesce(array_agg(DISTINCT conversation_id), '{}'::uuid[])
      INTO v_deleted, v_touched FROM gone;
    -- The preview (up to 120 characters of the last text) may quote a purged message, so any
    -- conversation this pass deleted from loses it, held messages or not; a closed conversation
    -- shows no preview.
    UPDATE conversations c SET last_message_preview = NULL
     WHERE c.id = ANY (v_touched)
       AND c.last_message_preview IS NOT NULL;
    SELECT count(*) INTO v_held_part FROM (
      SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.state = 'closed'
         AND c.closed_at <= now() - make_interval(days => (v_closed #>> '{}')::int)
         AND message_purge_held(m.conversation_id, m.id)
       LIMIT p_batch) h;
    v_held := v_held + v_held_part;
  END IF;

  -- b. The bodies of messages deleted long enough ago (0087: NULL on a deleted row only).
  IF v_erase IS NULL OR jsonb_typeof(v_erase) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    -- 0318 (M3): the chat media of messages deleted long enough ago (a body or not) is released
    -- for the media purge, unless a message that is not (live, held, or deleted more recently)
    -- still carries it. An asset released already is not taken again.
    UPDATE media_assets a
       SET purge_reason = 'chat_released', purge_after = LEAST(a.purge_after, now())
     WHERE a.kind IN ('chat_image', 'chat_voice')
       AND a.purge_reason IS DISTINCT FROM 'chat_released'
       AND a.id IN (SELECT ma.media_id FROM message_attachments ma
                      JOIN messages m ON m.conversation_id = ma.conversation_id
                                     AND m.id = ma.message_id AND m.created_at = ma.message_created_at
                     WHERE m.deleted_at IS NOT NULL
                       AND m.deleted_at <= now() - make_interval(days => (v_erase #>> '{}')::int)
                       AND NOT message_purge_held(m.conversation_id, m.id))
       AND NOT EXISTS (SELECT 1 FROM message_attachments o
                         JOIN messages om ON om.conversation_id = o.conversation_id
                                         AND om.id = o.message_id
                                         AND om.created_at = o.message_created_at
                        WHERE o.media_id = a.id
                          AND NOT (om.deleted_at IS NOT NULL
                                   AND om.deleted_at <= now() - make_interval(days => (v_erase #>> '{}')::int)
                                   AND NOT message_purge_held(om.conversation_id, om.id)));
    WITH due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM messages m
       WHERE m.deleted_at IS NOT NULL AND m.body IS NOT NULL
         AND m.deleted_at <= now() - make_interval(days => (v_erase #>> '{}')::int)
         AND NOT message_purge_held(m.conversation_id, m.id)
       LIMIT p_batch
         FOR UPDATE OF m SKIP LOCKED
    ), erased AS (
      UPDATE messages x SET body = NULL FROM due
       WHERE x.conversation_id = due.conversation_id AND x.id = due.id AND x.created_at = due.created_at
      RETURNING 1
    )
    SELECT count(*) INTO v_erased FROM erased;
    SELECT count(*) INTO v_held_part FROM (
      SELECT 1 FROM messages m
       WHERE m.deleted_at IS NOT NULL AND m.body IS NOT NULL
         AND m.deleted_at <= now() - make_interval(days => (v_erase #>> '{}')::int)
         AND message_purge_held(m.conversation_id, m.id)
       LIMIT p_batch) h;
    v_held := v_held + v_held_part;
  END IF;

  -- c. Idempotency keys (operational).
  IF v_ids IS NULL OR jsonb_typeof(v_ids) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    WITH due AS (
      SELECT k.sender_id, k.client_msg_id FROM message_client_ids k
       WHERE k.created_at <= now() - make_interval(days => (v_ids #>> '{}')::int)
       LIMIT p_batch
         FOR UPDATE SKIP LOCKED
    ), gone AS (
      DELETE FROM message_client_ids x USING due
       WHERE x.sender_id = due.sender_id AND x.client_msg_id = due.client_msg_id
      RETURNING 1
    )
    SELECT count(*) INTO v_client FROM gone;
    -- c2. Group post idempotency keys (0134, GAP-MOD12-14, P-0835), on the same key: counted
    -- with pass c in o_client_ids, so the result keeps its shape.
    WITH due AS (
      SELECT k.sender_id, k.client_msg_id FROM group_message_client_ids k
       WHERE k.created_at <= now() - make_interval(days => (v_ids #>> '{}')::int)
       LIMIT p_batch
         FOR UPDATE SKIP LOCKED
    ), gone AS (
      DELETE FROM group_message_client_ids x USING due
       WHERE x.sender_id = due.sender_id AND x.client_msg_id = due.client_msg_id
      RETURNING 1
    )
    SELECT v_client + count(*) INTO v_client FROM gone;
  END IF;

  -- d. ES6 failure rows (operational).
  IF v_fail IS NULL OR jsonb_typeof(v_fail) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    WITH due AS (
      SELECT f.id FROM message_failures f
       WHERE f.created_at <= now() - make_interval(days => (v_fail #>> '{}')::int)
       LIMIT p_batch
         FOR UPDATE SKIP LOCKED
    ), gone AS (
      DELETE FROM message_failures x USING due WHERE x.id = due.id RETURNING 1
    )
    SELECT count(*) INTO v_failures FROM gone;
  END IF;

  RETURN QUERY SELECT v_deleted, v_erased, v_held, v_client, v_failures, v_off;
END $$;
COMMENT ON FUNCTION purge_messages(int) IS
  'One batch of the message purge (messages.purge, MOD-08-WRK-04): messages of conversations closed chat.closed_purge_days ago deleted, bodies of messages deleted chat.deleted_erase_days ago erased, idempotency keys (chat and group posts, 0238) and failure rows past their retention deleted; held messages (message_purge_held) kept; rows claimed FOR UPDATE SKIP LOCKED; a key not set turns its pass off. The chat media of purged and erased messages that no kept message carries is released (purge_reason chat_released) for the media purge (0318). Worker only. Migration 0093 (TRX-268); group post keys added by 0238 (P-0835, TRX-609); media release by 0318 (P-1054, TRX-830).';
REVOKE ALL ON FUNCTION purge_messages(int) FROM PUBLIC;

-- 4 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION content_drop_unusable_media(p_entity text, p_data jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_out jsonb := p_data;
  v_key text;
BEGIN
  FOREACH v_key IN ARRAY CASE p_entity
      WHEN 'site_pages' THEN ARRAY['og_image_id']
      WHEN 'journal_articles' THEN ARRAY['hero_image_id']
      ELSE ARRAY[]::text[] END LOOP
    IF jsonb_typeof(v_out -> v_key) = 'string' AND NOT EXISTS (
         SELECT 1 FROM public.media_library m
          WHERE m.id::text = v_out ->> v_key AND m.status = 'ready' AND m.archived_at IS NULL
            AND NOT m.internal_only AND (m.expires_at IS NULL OR m.expires_at > now())
            AND (m.kind NOT IN ('image', 'illustration') OR m.processed_at IS NOT NULL)
            AND (m.kind <> 'video' OR jsonb_array_length(m.renditions) > 0)) THEN
      v_out := jsonb_set(v_out, ARRAY[v_key], 'null'::jsonb);
    END IF;
  END LOOP;
  IF jsonb_typeof(v_out -> 'seo') = 'object' AND jsonb_typeof(v_out -> 'seo' -> 'og_image') = 'string'
     AND NOT EXISTS (
       SELECT 1 FROM public.media_library m
        WHERE m.id::text = v_out -> 'seo' ->> 'og_image' AND m.status = 'ready'
          AND m.archived_at IS NULL AND NOT m.internal_only
          AND (m.expires_at IS NULL OR m.expires_at > now())
          AND (m.kind NOT IN ('image', 'illustration') OR m.processed_at IS NOT NULL)
          AND (m.kind <> 'video' OR jsonb_array_length(m.renditions) > 0)) THEN
    v_out := jsonb_set(v_out, '{seo,og_image}', 'null'::jsonb);
  END IF;
  RETURN v_out;
END;
$$;
COMMENT ON FUNCTION content_drop_unusable_media(text, jsonb) IS
  'P-0857 (TRX-631): an exported page''s og_image_id, an article''s hero_image_id and an SEO og_image become null when the media they name is archived, expired, internal, not ready, an image not yet processed, or (0318, P-1054) a video not yet sanitised. Called by content_live_export() as its owner.';

CREATE OR REPLACE FUNCTION content_live_export(p_locale text)
RETURNS TABLE (entity_type text, entity_id text, revision integer, data jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t text;
BEGIN
  IF p_locale IS NULL OR p_locale NOT IN ('en', 'pcm', 'fr') THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  FOREACH t IN ARRAY content_export_tables() LOOP
    RETURN QUERY EXECUTE format(
      'SELECT %L::text, x.id::text, r.version,
              content_drop_stale_figures(%L,
                content_drop_unusable_media(%L, content_public_row(%L, r.data)))
         FROM public.%I x
         JOIN public.content_revisions r ON r.id = x.live_revision_id
        WHERE x.live_revision_id IS NOT NULL %s %s
        ORDER BY x.id',
      t, t, t, t, t,
      CASE WHEN t IN ('careers_jobs', 'press_items') THEN '' ELSE 'AND x.locale::text = $1' END,
      CASE WHEN t = 'stories' THEN 'AND x.withdrawn_at IS NULL' ELSE '' END)
    USING p_locale;
  END LOOP;

  RETURN QUERY
    SELECT 'site_settings'::text, s.key, s.version, f.data
      FROM public.site_settings s
     CROSS JOIN LATERAL (SELECT content_drop_stale_figures('site_settings',
                           content_public_row('site_settings', to_jsonb(s))) AS data) f
     WHERE f.data IS NOT NULL
     ORDER BY s.key;
  RETURN QUERY
    SELECT 'redirects'::text, d.id::text, NULL::integer, content_public_row('redirects', to_jsonb(d))
      FROM public.redirects d
     WHERE (d.locale IS NULL OR d.locale::text = p_locale)
       AND (d.expires_at IS NULL OR d.expires_at > now())
     ORDER BY d.from_path;
  RETURN QUERY
    SELECT 'countries'::text, c.iso2::text, NULL::integer,
           content_public_row('countries', to_jsonb(c) || jsonb_build_object(
             'emergency_number_verified', c.emergency_number_verified_at IS NOT NULL))
      FROM public.countries c ORDER BY c.iso2;
  RETURN QUERY
    SELECT 'journal_categories'::text, g.id::text, NULL::integer,
           content_public_row('journal_categories', to_jsonb(g))
      FROM public.journal_categories g WHERE g.is_active ORDER BY g.sort, g.id;
  RETURN QUERY
    SELECT 'journal_authors'::text, a.id::text, NULL::integer,
           content_public_row('journal_authors', to_jsonb(a))
      FROM public.journal_authors a WHERE a.is_active ORDER BY a.id;
  RETURN QUERY
    SELECT 'help_categories'::text, h.id::text, NULL::integer,
           content_public_row('help_categories', to_jsonb(h))
      FROM public.help_categories h WHERE h.is_active ORDER BY h.sort, h.id;
  RETURN QUERY
    SELECT 'media_library'::text, m.id::text, m.version,
           content_public_row('media_library', to_jsonb(m))
      FROM public.media_library m
     WHERE m.status = 'ready' AND m.archived_at IS NULL AND NOT m.internal_only
       AND (m.expires_at IS NULL OR m.expires_at > now())
       -- 0255: an image or illustration only once processed (its renditions made, the original's
       -- metadata never handed to the build).
       AND (m.kind NOT IN ('image', 'illustration') OR m.processed_at IS NOT NULL)
       -- 0318 (P-1054, M9): a video only once sanitised (renditions made); nothing makes them
       -- yet (GAP-MOD04-04), so no video reaches the build.
       AND (m.kind <> 'video' OR jsonb_array_length(m.renditions) > 0)
     ORDER BY m.id;
END;
$$;

COMMENT ON FUNCTION content_live_export(text) IS
  'P-0856 (TRX-630, TRX-021, TRX-023): the website build''s content for one locale: each live item''s published snapshot (never a draft; investors excluded; withdrawn stories never), site settings, unexpired redirects, countries, active categories and authors, ready public media; public keys only. P-0857 (TRX-631, 0255): a hero or Open Graph image that is no longer usable is null, and an image or illustration is listed only once processed. P-0937 (TRX-712, 0292, MOD-15 rule 7): a figure older than 90 days, or with no as_of, is hidden. P-1054 (TRX-830, 0318): a video is listed only once sanitised. Member API only (the route checks the build token first).';

REVOKE ALL ON FUNCTION content_drop_unusable_media(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION content_live_export(text) FROM PUBLIC;

-- 5 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION open_investor_grant(p_hash sha256_hash)
RETURNS TABLE (outcome text, storage_key text, mime_type text, file_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_grant investor_document_grants%ROWTYPE;
  v_doc investor_documents%ROWTYPE;
  v_file media_library%ROWTYPE;
BEGIN
  IF p_hash IS NULL THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_grant FROM public.investor_document_grants WHERE token_hash = p_hash FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  SELECT * INTO v_doc FROM public.investor_documents WHERE id = v_grant.document_id;
  SELECT * INTO v_file FROM public.media_library WHERE id = v_doc.file_id;
  IF v_grant.revoked_at IS NOT NULL OR v_grant.link_expires_at <= now()
     OR v_doc.visibility <> 'gated' OR v_doc.status = 'archived'
     OR NOT (v_doc.status = 'published' OR v_doc.live_revision_id IS NOT NULL)
     OR v_file.id IS NULL OR v_file.status <> 'ready'
     -- 0318 (P-1054, M10): an archived file, or one whose licence or consent expired, is not opened.
     OR v_file.archived_at IS NOT NULL
     OR (v_file.expires_at IS NOT NULL AND v_file.expires_at <= now()) THEN
    RETURN QUERY SELECT 'expired'::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  UPDATE public.investor_document_grants
     SET open_count = open_count + 1, opened_at = coalesce(opened_at, now()), last_opened_at = now()
   WHERE id = v_grant.id;
  RETURN QUERY SELECT 'opened'::text, v_file.storage_key, v_file.mime_type,
                      coalesce(nullif(v_doc.slug, ''), 'investor-document');
END;
$$;
REVOKE ALL ON FUNCTION open_investor_grant(sha256_hash) FROM PUBLIC;
COMMENT ON FUNCTION open_investor_grant(sha256_hash) IS
  'P-0871 (TRX-646, MOD-15 rule 17, [WEB §5.5]): an investor document grant''s W09 link. not_found for an unknown token; expired when revoked, past link_expires_at, the document is no longer live and gated with a ready file, or (0318, P-1054) the file is archived or its licence or consent expired; else the open is counted and the file''s storage key, type and a file name returned. Member API only (the route runs the token pipeline first).';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION purge_messages(int) TO app_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION content_live_export(text) TO app_api;
    GRANT EXECUTE ON FUNCTION open_investor_grant(sha256_hash) TO app_api;
  END IF;
END $$;

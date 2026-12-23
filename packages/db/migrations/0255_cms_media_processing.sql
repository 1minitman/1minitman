-- 0255 · MOD-15-WRK-01b (P-0857; TRX-631; GAP-MOD15-14, GAP-MOD15-27 narrowed), as ruled by
-- api-coordinator on 23 Dec 2026. Phase: expand; columns and an index on media_library, two cron
-- seeds, one new function and content_live_export() (0253) redefined.
--
-- 1. cms.media.process's bookkeeping on media_library:
--    * processed_at: when the job re-encoded the item (images and illustrations: metadata stripped,
--      renditions written to the variants bucket under cms/{id}/) or re-checked its file signature
--      (video, document). The publish validator refuses an image or illustration without it
--      (422 media_unprocessed, every environment, ruling A).
--    * processing_attempts (0 to 3), last_error (a short code, never a file name or a path) and
--      next_attempt_at (the back-off): a failure is retried after 5 and then 20 minutes and given
--      up after the third attempt, with one alert; an admin re-queues it
--      (POST /admin/v1/cms/media/{id}/reprocess resets the three).
--    * idx_media_library_unprocessed: the job's poll, ready items still to process.
-- 2. Cron (GAP-MOD15-14, Q5): cms.media.process every minute, media.expiry daily at 02:00 UTC.
-- 3. content_drop_unusable_media(entity, data): in an exported row, a page's og_image_id, an
--    article's hero_image_id and an SEO og_image that point at media no longer usable (archived,
--    expired, internal, not ready, or an image not processed) become null, so the site never links
--    a file it may not show (Q3: an expired hero or Open Graph image does not take the page down;
--    media.expiry alerts the editor). content_live_export() is 0253's, copied from #852's head,
--    with that call added and, in its media part, an image or illustration listed only once
--    processed (its original, metadata intact, never reaches the build; review of #857); its
--    search_path, REVOKE and grant are restated.
--
-- Run notes
--   * Safe on a live database: nullable columns and a column with a constant default (no
--     rewrite), a partial index on a small table, function replacements.
--   * Safe to run a second time.
--   * Down: restore 0253's content_live_export(); DROP FUNCTION content_drop_unusable_media(text,
--     jsonb); DROP INDEX idx_media_library_unprocessed; ALTER TABLE media_library DROP COLUMN
--     next_attempt_at, DROP COLUMN last_error, DROP COLUMN processing_attempts, DROP COLUMN
--     processed_at; UPDATE worker_jobs SET cron = NULL WHERE name IN ('cms.media.process',
--     'media.expiry').

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE media_library
  ADD COLUMN IF NOT EXISTS processed_at timestamptz,
  ADD COLUMN IF NOT EXISTS processing_attempts smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;

ALTER TABLE media_library DROP CONSTRAINT IF EXISTS ck_media_library_processing_attempts;
ALTER TABLE media_library ADD CONSTRAINT ck_media_library_processing_attempts
  CHECK (processing_attempts BETWEEN 0 AND 3);
ALTER TABLE media_library DROP CONSTRAINT IF EXISTS ck_media_library_last_error;
ALTER TABLE media_library ADD CONSTRAINT ck_media_library_last_error
  CHECK (last_error IS NULL OR last_error ~ '^[a-z_]{1,40}$');

CREATE INDEX IF NOT EXISTS idx_media_library_unprocessed ON media_library (created_at, id)
  WHERE status = 'ready' AND processed_at IS NULL AND processing_attempts < 3;

COMMENT ON COLUMN media_library.processed_at IS
  'When cms.media.process re-encoded the item into its renditions, or re-checked a video or document''s signature (P-0857, TRX-631, migration 0255). An image or illustration without it does not publish (media_unprocessed).';
COMMENT ON COLUMN media_library.processing_attempts IS
  'cms.media.process attempts so far (0255): at 3 it gives up and alerts once; POST /cms/media/{id}/reprocess resets it.';
COMMENT ON COLUMN media_library.last_error IS
  'The last processing failure as a short code (object_missing, signature_mismatch, provider_unavailable, transcode_failed, storage_failed), never a file name (0255).';
COMMENT ON COLUMN media_library.next_attempt_at IS
  'cms.media.process waits until then before the next attempt: 5 minutes after the first failure, 20 after the second (0255).';

-- 2 ------------------------------------------------------------------------------------------
UPDATE worker_jobs SET cron = '* * * * *' WHERE name = 'cms.media.process' AND cron IS NULL;
UPDATE worker_jobs SET cron = '0 2 * * *' WHERE name = 'media.expiry' AND cron IS NULL;
UPDATE worker_jobs
   SET schedule = 'every minute (completed uploads)'
 WHERE name = 'cms.media.process' AND schedule = 'on upload complete';

-- 3 ------------------------------------------------------------------------------------------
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
            AND (m.kind NOT IN ('image', 'illustration') OR m.processed_at IS NOT NULL)) THEN
      v_out := jsonb_set(v_out, ARRAY[v_key], 'null'::jsonb);
    END IF;
  END LOOP;
  IF jsonb_typeof(v_out -> 'seo') = 'object' AND jsonb_typeof(v_out -> 'seo' -> 'og_image') = 'string'
     AND NOT EXISTS (
       SELECT 1 FROM public.media_library m
        WHERE m.id::text = v_out -> 'seo' ->> 'og_image' AND m.status = 'ready'
          AND m.archived_at IS NULL AND NOT m.internal_only
          AND (m.expires_at IS NULL OR m.expires_at > now())
          AND (m.kind NOT IN ('image', 'illustration') OR m.processed_at IS NOT NULL)) THEN
    v_out := jsonb_set(v_out, '{seo,og_image}', 'null'::jsonb);
  END IF;
  RETURN v_out;
END;
$$;
COMMENT ON FUNCTION content_drop_unusable_media(text, jsonb) IS
  'P-0857 (TRX-631): an exported page''s og_image_id, an article''s hero_image_id and an SEO og_image become null when the media they name is archived, expired, internal, not ready, or an image not yet processed. Called by content_live_export() as its owner.';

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
              content_drop_unusable_media(%L, content_public_row(%L, r.data))
         FROM public.%I x
         JOIN public.content_revisions r ON r.id = x.live_revision_id
        WHERE x.live_revision_id IS NOT NULL %s %s
        ORDER BY x.id',
      t, t, t, t,
      CASE WHEN t IN ('careers_jobs', 'press_items') THEN '' ELSE 'AND x.locale::text = $1' END,
      CASE WHEN t = 'stories' THEN 'AND x.withdrawn_at IS NULL' ELSE '' END)
    USING p_locale;
  END LOOP;

  RETURN QUERY
    SELECT 'site_settings'::text, s.key, s.version, content_public_row('site_settings', to_jsonb(s))
      FROM public.site_settings s ORDER BY s.key;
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
     ORDER BY m.id;
END;
$$;

COMMENT ON FUNCTION content_live_export(text) IS
  'P-0856 (TRX-630, TRX-021, TRX-023): the website build''s content for one locale: each live item''s published snapshot (never a draft; investors excluded; withdrawn stories never), site settings, unexpired redirects, countries, active categories and authors, ready public media; public keys only. P-0857 (TRX-631, 0255): a hero or Open Graph image that is no longer usable is null, and an image or illustration is listed only once processed. Member API only (the route checks the build token first).';

REVOKE ALL ON FUNCTION content_drop_unusable_media(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION content_live_export(text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION content_live_export(text) TO app_api;
  END IF;
END $$;

-- 0319 · Purge archived CMS media after its retention (P-1070; TRX-846; survey row M10 stage 2),
-- as planned with api-coordinator on 26 Dec 2026 (the plan's five questions approved as
-- recommended). Phase: expand; two config keys, one function and one index, no table change.
--
-- retention.purge gains a part (apps/worker/src/retention/cms-media.ts, rule cms_archived_media)
-- that deletes a media_library item's objects (the original in quarantine, every rendition in
-- variants) and then its row, in one transaction, for two cohorts:
--   * a withdrawn story's photos (stories.image_id and photo_ids of a story whose consent is
--     withdrawn), `retention.story_withdrawn_media_hours` after the withdrawal, even where another
--     page still names them (consent is gone), unless a legal hold covers one of the story's
--     consents (its user or its contact submission);
--   * every other archived item, `retention.cms_archived_media_days` after `archived_at`, only once
--     the key is set, never while media_library_live_uses() is true and never while an investor
--     document or a press item names it (both are kept permanently).
-- Sources: story_consents "removed within 24 h of a withdrawal" (DN-18); 1MM-DB-06 §5, MOD-15 and
-- LOG-03 are silent on archived CMS media, so its period is counsel's and seeded unset.
--
-- 1. Keys, server-only, group privacy (beside retention.age_check_id_days, 0310):
--    * retention.story_withdrawn_media_hours = 24 (1..720 hours), owner to confirm;
--    * retention.cms_archived_media_days = unset (JSON null; 30..3650 days), set by counsel: until
--      then the general cohort is never purged.
-- 2. media_library_live_uses(uuid): true while the working row of a live item (published, or with
--    a live snapshot, or approved or scheduled to go live: content_run_schedule() publishes without
--    the API validator's rule 6, review of #1045) or a live snapshot (the content_revisions row its
--    live_revision_id names)
--    names the item. Built from media.expiry's USES (apps/worker/src/jobs/media-expiry.ts; blocks,
--    pages and their sections, articles, stories, press items, Open Graph and hero images), with
--    investor documents (file_id, attachment_ids) and journal author photos added. STABLE,
--    SECURITY DEFINER with a pinned search_path; the worker alone executes it.
-- 3. idx_media_lib_archived: the purge's scan of archived items (no index on archived_at before).
--
-- Run notes
--   * Safe on a live database: data, a new function and a partial index on a small table.
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new rows (as for 0007).
--   * Safe to run a second time (the inserts do nothing on conflict; the function is replaced as it
--     was; the index exists).
--   * No statement names a role outside the guarded grant; roles.sql repeats it, so a fresh cluster
--     (migrations before roles) gets it at the roles step. The worker already deletes
--     media_library rows through its table grant (roles.sql).
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: DROP INDEX idx_media_lib_archived; DROP FUNCTION media_library_live_uses(uuid);
--     DELETE FROM remote_config WHERE key IN ('retention.story_withdrawn_media_hours',
--     'retention.cms_archived_media_days'). Purged items cannot be brought back.

-- 1 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('retention.story_withdrawn_media_hours', '24', 'int',
   'Hours after a story''s consent is withdrawn that its photos (image and photo_ids) are kept before retention.purge deletes their files and library rows (story_consents: removed within 24 h of a withdrawal; legal holds on a partner keep them). Owner to confirm',
   false, 'TRX-846; story_consents retention (24 h)', 1, 720, 'hours', 'privacy'),
  ('retention.cms_archived_media_days', 'null', 'int',
   'Days after a library item is archived that retention.purge deletes its files and row, unless live content still names it or an investor document or press item uses it. Not set: nothing is purged by age until the period is set by counsel (DB-06 is silent)',
   false, 'TRX-846; DB-06 silent: counsel', 30, 3650, 'days', 'privacy')
ON CONFLICT (key) DO NOTHING;

-- 2 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION media_library_live_uses(p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT
    -- The working row of a live item: published, or with a live snapshot (B2).
    EXISTS (SELECT 1 FROM site_blocks x
             WHERE (x.status IN ('published', 'approved', 'scheduled') OR x.live_revision_id IS NOT NULL)
               AND x.content::text LIKE '%' || p_id::text || '%')
    OR EXISTS (SELECT 1 FROM site_pages x JOIN site_page_sections s ON s.page_id = x.id
                WHERE (x.status IN ('published', 'approved', 'scheduled') OR x.live_revision_id IS NOT NULL)
                  AND s.inline_content::text LIKE '%' || p_id::text || '%')
    OR EXISTS (SELECT 1 FROM journal_articles x
                WHERE (x.status IN ('published', 'approved', 'scheduled') OR x.live_revision_id IS NOT NULL)
                  AND x.body::text LIKE '%' || p_id::text || '%')
    OR EXISTS (SELECT 1 FROM stories x
                WHERE (x.status IN ('published', 'approved', 'scheduled') OR x.live_revision_id IS NOT NULL)
                  AND (x.image_id = p_id OR p_id = ANY (x.photo_ids)))
    OR EXISTS (SELECT 1 FROM press_items x
                WHERE (x.status IN ('published', 'approved', 'scheduled') OR x.live_revision_id IS NOT NULL)
                  AND (x.logo_id = p_id OR x.file_id = p_id OR p_id = ANY (x.attachment_ids)))
    OR EXISTS (SELECT 1 FROM site_pages x
                WHERE (x.status IN ('published', 'approved', 'scheduled') OR x.live_revision_id IS NOT NULL)
                  AND x.og_image_id = p_id)
    OR EXISTS (SELECT 1 FROM journal_articles x
                WHERE (x.status IN ('published', 'approved', 'scheduled') OR x.live_revision_id IS NOT NULL)
                  AND (x.hero_image_id = p_id OR x.seo ->> 'og_image' = p_id::text))
    OR EXISTS (SELECT 1 FROM investor_documents x
                WHERE (x.status IN ('published', 'approved', 'scheduled') OR x.live_revision_id IS NOT NULL)
                  AND (x.file_id = p_id OR p_id = ANY (x.attachment_ids)))
    -- An author's photo shows wherever the author does: any author row keeps it.
    OR EXISTS (SELECT 1 FROM journal_authors a WHERE a.photo_id = p_id)
    -- The same uses in the live snapshot (0253 builds the site from it, not from the row).
    OR EXISTS (SELECT 1 FROM site_blocks x JOIN content_revisions r ON r.id = x.live_revision_id
                WHERE (r.data -> 'content')::text LIKE '%' || p_id::text || '%')
    OR EXISTS (SELECT 1 FROM site_pages x JOIN content_revisions r ON r.id = x.live_revision_id
                CROSS JOIN LATERAL jsonb_array_elements(
                  CASE WHEN jsonb_typeof(r.data -> 'sections') = 'array' THEN r.data -> 'sections'
                       ELSE '[]'::jsonb END) AS s(section)
                WHERE (s.section -> 'inline_content')::text LIKE '%' || p_id::text || '%')
    OR EXISTS (SELECT 1 FROM journal_articles x JOIN content_revisions r ON r.id = x.live_revision_id
                WHERE (r.data -> 'body')::text LIKE '%' || p_id::text || '%')
    OR EXISTS (SELECT 1 FROM stories x JOIN content_revisions r ON r.id = x.live_revision_id
                WHERE r.data ->> 'image_id' = p_id::text
                   OR coalesce(r.data -> 'photo_ids', '[]'::jsonb) ? p_id::text)
    OR EXISTS (SELECT 1 FROM press_items x JOIN content_revisions r ON r.id = x.live_revision_id
                WHERE r.data ->> 'logo_id' = p_id::text OR r.data ->> 'file_id' = p_id::text
                   OR coalesce(r.data -> 'attachment_ids', '[]'::jsonb) ? p_id::text)
    OR EXISTS (SELECT 1 FROM site_pages x JOIN content_revisions r ON r.id = x.live_revision_id
                WHERE r.data ->> 'og_image_id' = p_id::text)
    OR EXISTS (SELECT 1 FROM journal_articles x JOIN content_revisions r ON r.id = x.live_revision_id
                WHERE r.data ->> 'hero_image_id' = p_id::text
                   OR r.data -> 'seo' ->> 'og_image' = p_id::text)
    OR EXISTS (SELECT 1 FROM investor_documents x JOIN content_revisions r ON r.id = x.live_revision_id
                WHERE r.data ->> 'file_id' = p_id::text
                   OR coalesce(r.data -> 'attachment_ids', '[]'::jsonb) ? p_id::text)
$$;
REVOKE ALL ON FUNCTION media_library_live_uses(uuid) FROM PUBLIC;
COMMENT ON FUNCTION media_library_live_uses(uuid) IS
  'P-1070 (TRX-846): true while live content names the library item: the working row of a live item (published or with a live snapshot) or its live snapshot, for blocks, pages and sections, articles, stories, press items, page Open Graph and article hero images (media.expiry''s USES), investor documents (file_id, attachment_ids), and any journal author photo. retention.purge keeps an archived item while it is true. Worker only.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION media_library_live_uses(uuid) TO app_worker;
  END IF;
END $$;

-- 3 ------------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_media_lib_archived ON media_library (archived_at)
  WHERE archived_at IS NOT NULL;

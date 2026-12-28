-- 0345 · P-1201 (TRX-975, TRX-108; GAP-MOD00-14, UIU-035), as ruled by api-coordinator on 28 Dec
-- 2026. Phase: expand; one column with a constant default and its named CHECK on help_articles, and
-- three functions replaced (no signature or return type changed, so every grant stands).
--
-- TRX-108 (26 Nov 2026): a help article is written for members (`member`, the default) or for staff
-- (`staff`). Members and visitors read `member` articles only; the console's staff help (any signed-in
-- admin, ruling 1) reads `staff` articles only; A27 manages both.
--
-- 1. help_articles.audience text NOT NULL DEFAULT 'member', ck_help_articles_audience naming the two
--    values. Every existing article is a member article. No index: the member reads already filter
--    help_articles by locale, slug and status and add the audience to the same rows; the staff list
--    reads the few live staff articles of a small table (a few hundred rows).
-- 2. An article serves an audience only while its row AND its live publish snapshot
--    (`content_revisions.data`, written by content_snapshot() from the whole row, so it carries the
--    audience from now on; an older snapshot has none and counts as `member`) are that audience. So
--    an edit that moves a published staff article to `member` does not hand members the text that was
--    reviewed and published for staff: nothing is served to members until the article is published
--    again as a member article (and the reverse for staff). The API's reads apply the same rule.
-- 3. cast_help_vote(uuid, boolean, boolean, bytea) (from 0140): only a live member article takes a
--    vote, so a direct call with a staff article's id cannot move its counters.
-- 4. content_live_export(text) (from 0318): the website build never receives a staff article.
-- 5. content_preview(text, uuid, text) (from 0253): a website preview link never shows a staff
--    article (null, as an archived item).
--
-- Grants: none needed. app_api (SELECT, UPDATE) and app_admin_api read and write help_articles
-- through roles.sql's table grants, which cover a new column (no column-level grants on this table;
-- proven in change-set-0345.test.ts); help_articles has no row policy. The three functions keep
-- their signatures, SECURITY DEFINER, `SET search_path = public, pg_temp`, REVOKE FROM PUBLIC and
-- their app_api EXECUTE grants exactly as their last definitions had them (0140 with roles.sql;
-- 0318 and 0253 also re-grant in a guarded block, repeated at the end of this file), so
-- app-api-grants.test.ts's API_FUNCTIONS is unchanged.
--
-- Run notes
--   * Safe on a live database: a NOT NULL column with a constant default (no table rewrite) and a
--     CHECK every row meets (all rows take the default).
--   * Safe to run a second time (IF NOT EXISTS; the CHECK is added only when missing; CREATE OR
--     REPLACE).
--   * The only statements naming a role are 0318's and 0253's guarded EXECUTE grants to app_api,
--     repeated (roles.sql grants the same).
--   * After this file, regenerate packages/db/src/generated/migrations.ts
--     (`pnpm db:migrations-manifest`).
--   * Down: restore 0140's cast_help_vote, 0318's content_live_export and 0253's content_preview;
--     ALTER TABLE help_articles DROP CONSTRAINT ck_help_articles_audience, DROP COLUMN audience
--     (staff articles then become member articles: archive them first).

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE help_articles ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'member';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.help_articles'::regclass
                    AND conname = 'ck_help_articles_audience') THEN
    ALTER TABLE help_articles ADD CONSTRAINT ck_help_articles_audience
      CHECK (audience IN ('member', 'staff'));
  END IF;
END $$;

COMMENT ON COLUMN help_articles.audience IS
  'TRX-108 (P-1201, TRX-975, migration 0345): member (the default; the member and public help, the website build and preview) or staff (the console''s staff help). An article serves an audience only while its row and its live snapshot are that audience.';

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cast_help_vote(p_article uuid, p_helpful boolean, p_opened_chat boolean,
                                          p_visit_hash bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_member uuid := app_current_user_id();
  v_inserted uuid;
  v_old boolean;
BEGIN
  IF v_member IS NULL AND (p_visit_hash IS NULL OR octet_length(p_visit_hash) <> 32) THEN
    RAISE EXCEPTION 'a visitor''s vote needs its visit hash' USING ERRCODE = '22023';
  END IF;
  -- 0345 (P-1201): a member article only, by its row and its live snapshot.
  IF NOT EXISTS (SELECT 1 FROM help_articles a
                   JOIN content_revisions r ON r.id = a.live_revision_id
                  WHERE a.id = p_article AND a.status <> 'archived'
                    AND (a.unpublish_at IS NULL OR a.unpublish_at > now())
                    AND a.audience = 'member'
                    AND coalesce(r.data ->> 'audience', 'member') = 'member') THEN
    RAISE EXCEPTION 'help article % is not live', p_article USING ERRCODE = 'P0002';
  END IF;
  IF v_member IS NOT NULL THEN
    INSERT INTO help_article_votes (article_id, user_id, helpful, opened_chat)
    VALUES (p_article, v_member, p_helpful, p_opened_chat)
    ON CONFLICT (article_id, user_id) WHERE user_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_inserted;
  ELSE
    INSERT INTO help_article_votes (article_id, anon_device_hash, helpful, opened_chat)
    VALUES (p_article, p_visit_hash, p_helpful, p_opened_chat)
    ON CONFLICT (article_id, anon_device_hash) WHERE user_id IS NULL DO NOTHING
    RETURNING id INTO v_inserted;
  END IF;

  IF v_inserted IS NOT NULL THEN
    UPDATE help_articles
       SET helpful_yes = helpful_yes + (CASE WHEN p_helpful THEN 1 ELSE 0 END),
           helpful_no  = helpful_no  + (CASE WHEN p_helpful THEN 0 ELSE 1 END)
     WHERE id = p_article;
    RETURN 'inserted';
  END IF;

  -- A vote already stands: lock it, change it, and move the counters by the difference.
  SELECT v.helpful INTO v_old FROM help_article_votes v
   WHERE v.article_id = p_article
     AND (CASE WHEN v_member IS NOT NULL THEN v.user_id = v_member
               ELSE v.user_id IS NULL AND v.anon_device_hash = p_visit_hash END)
   FOR UPDATE;
  UPDATE help_article_votes v SET helpful = p_helpful, opened_chat = v.opened_chat OR p_opened_chat
   WHERE v.article_id = p_article
     AND (CASE WHEN v_member IS NOT NULL THEN v.user_id = v_member
               ELSE v.user_id IS NULL AND v.anon_device_hash = p_visit_hash END);
  IF v_old IS NOT DISTINCT FROM p_helpful THEN
    RETURN 'unchanged';
  END IF;
  UPDATE help_articles
     SET helpful_yes = greatest(helpful_yes + (CASE WHEN p_helpful THEN 1 ELSE -1 END), 0),
         helpful_no  = greatest(helpful_no  + (CASE WHEN p_helpful THEN -1 ELSE 1 END), 0)
   WHERE id = p_article;
  RETURN 'changed';
END $$;
REVOKE ALL ON FUNCTION cast_help_vote(uuid, boolean, boolean, bytea) FROM PUBLIC;
COMMENT ON FUNCTION cast_help_vote(uuid, boolean, boolean, bytea) IS 'MOD-14 rule 3 (P-0540, TRX-325): casts or changes the caller''s vote on a help article (the member''s, else the visit hash''s), moving helpful_yes / helpful_no in the same transaction; one vote per member or visit per article (uq_help_vote_user, uq_help_vote_anon). 0345 (P-1201, TRX-975): a live member article only.';

-- 4 ------------------------------------------------------------------------------------------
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
      CASE WHEN t = 'stories' THEN 'AND x.withdrawn_at IS NULL'
           -- 0345 (P-1201): a member help article only, by its row and its live snapshot.
           WHEN t = 'help_articles'
             THEN 'AND x.audience = ''member'' AND coalesce(r.data ->> ''audience'', ''member'') = ''member'''
           ELSE '' END)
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
  'P-0856 (TRX-630, TRX-021, TRX-023): the website build''s content for one locale: each live item''s published snapshot (never a draft; investors excluded; withdrawn stories never), site settings, unexpired redirects, countries, active categories and authors, ready public media; public keys only. P-0857 (TRX-631, 0255): a hero or Open Graph image that is no longer usable is null, and an image or illustration is listed only once processed. P-0937 (TRX-712, 0292, MOD-15 rule 7): a figure older than 90 days, or with no as_of, is hidden. P-1054 (TRX-830, 0318): a video is listed only once sanitised. P-1201 (TRX-975, 0345): a staff help article never. Member API only (the route checks the build token first).';

REVOKE ALL ON FUNCTION content_live_export(text) FROM PUBLIC;

-- 5 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION content_preview(p_entity_type text, p_id uuid, p_locale text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_row jsonb;
  v_out jsonb;
BEGIN
  IF p_entity_type IS NULL OR p_id IS NULL OR NOT (p_entity_type = ANY (content_export_tables()))
  THEN
    RETURN NULL;
  END IF;
  EXECUTE format('SELECT to_jsonb(x) FROM public.%I x WHERE x.id = $1', p_entity_type)
    INTO v_row USING p_id;
  IF v_row IS NULL OR v_row ->> 'status' = 'archived'
     OR (v_row ? 'locale' AND (v_row ->> 'locale') IS DISTINCT FROM p_locale)
     OR (p_entity_type = 'stories' AND v_row ->> 'withdrawn_at' IS NOT NULL)
     -- 0345 (P-1201): a staff help article is never previewed on the website.
     OR (p_entity_type = 'help_articles' AND (v_row ->> 'audience') IS DISTINCT FROM 'member') THEN
    RETURN NULL;
  END IF;
  IF p_entity_type = 'site_pages' THEN
    v_row := v_row || jsonb_build_object('sections', (
      SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.position), '[]'::jsonb)
        FROM public.site_page_sections s WHERE s.page_id = p_id));
  END IF;
  v_out := content_public_row(p_entity_type, v_row);
  IF p_entity_type = 'site_pages' THEN
    v_out := v_out || jsonb_build_object('blocks', (
      SELECT coalesce(jsonb_agg(content_public_row('site_blocks', to_jsonb(b)) ORDER BY b.id),
                      '[]'::jsonb)
        FROM public.site_blocks b
       WHERE b.id IN (SELECT s.block_id FROM public.site_page_sections s
                       WHERE s.page_id = p_id AND s.block_id IS NOT NULL)));
  END IF;
  RETURN jsonb_build_object('entity_type', p_entity_type, 'status', v_row ->> 'status',
                            'data', v_out);
END;
$$;
COMMENT ON FUNCTION content_preview(text, uuid, text) IS
  'P-0856 (TRX-630, TRX-021; GAP-MOD15-02): one item''s working copy for a signed preview link: the export''s allowlist and public keys, investors excluded; null for an archived item, a withdrawn story, (0345, P-1201) a staff help article, another locale, an unknown type or id. A page carries its current sections and the blocks they use. Member API only (the route checks the token''s signature and expiry first).';

REVOKE ALL ON FUNCTION content_preview(text, uuid, text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION content_live_export(text) TO app_api;
    GRANT EXECUTE ON FUNCTION content_preview(text, uuid, text) TO app_api;
  END IF;
END $$;

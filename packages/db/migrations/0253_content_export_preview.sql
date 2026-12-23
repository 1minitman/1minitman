-- 0253 · MOD-15-API-07 (P-0856; TRX-630; TRX-021, TRX-023; GAP-MOD15-02, GAP-MOD15-12), as ruled
-- by api-coordinator on 23 Dec 2026. Phase: expand; functions only, no table change.
--
-- The website build reads its content, and a preview link reads a draft, through the member and
-- public API login (app_api), which has no right on the CMS tables (0155). Two narrow definers give
-- it exactly what the website may show, and nothing else:
--
-- content_live_export(p_locale): every live item of a locale, as the build needs it.
--   * Workflow content: each item whose live_revision_id is set (B2: an item being edited stays
--     live at its published snapshot; unpublish and archive clear it), read from that snapshot in
--     content_revisions, never from the working row. A page's snapshot holds its sections
--     (TRX-023, 0152). Localised tables give the rows of p_locale; careers_jobs and press_items have
--     no locale and come with every locale. A story whose consent was withdrawn is never served,
--     whatever its status.
--   * Reference data the pages need: site settings, redirects not yet expired (p_locale's and
--     those of every locale), countries (with whether the emergency number is verified, TRX-022),
--     the active journal and help categories and journal authors, and the media library's ready,
--     public, unexpired items.
--   * Not served: investor documents (gated by their grants), applications, waitlist, consents,
--     contact and every other table.
--   An unknown locale is refused (22023).
--
-- content_preview(p_entity_type, p_id, p_locale): one item's working copy (draft content), for a
--   signed preview link the API has already checked. Same allowlist and public fields as the
--   export; investor documents excluded; an archived item, a withdrawn story or an item of another
--   locale answers null, as does an unknown type or id. A page comes with its current sections and
--   the blocks they use. Residual risk (recorded in P-0856): app_api can read a draft by type and
--   id through this function; the API calls it only after the token's signature and expiry check.
--
-- Public fields only: content_public_keys(entity) pins, per entity, the keys a row may carry out;
-- every other key of a row or snapshot (reviewer and approver ids, review comments, internal
-- notes, consent references, e-mail addresses, licence and model-release references, counters) is
-- dropped. content_public_row() applies it and filters a page's sections the same way (a press
-- logo needs its permission already: CHECK on press_items). A change to the lists is a migration
-- and a test change (change-set-0253.test.ts pins them).
--
-- SECURITY DEFINER, search_path pinned, EXECUTE revoked from PUBLIC; the two readers are granted
-- to the member API only, guarded as CI migrates before the roles exist (roles.sql repeats them).
-- The definer's owner owns content_revisions, whose row-level security (0155) is not forced.
--
-- Run notes
--   * Safe on a live database: new functions only.
--   * Safe to run a second time.
--   * Down: DROP FUNCTION content_preview(text, uuid, text), content_live_export(text),
--     content_public_row(text, jsonb), content_public_keys(text), content_export_tables().

CREATE OR REPLACE FUNCTION content_export_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT ARRAY['site_pages', 'site_blocks', 'stories', 'careers_jobs', 'press_items',
               'help_articles', 'legal_documents', 'faqs', 'journal_articles']::text[]
$$;
COMMENT ON FUNCTION content_export_tables() IS
  'P-0856 (TRX-630): the workflow tables the website export and preview read: content_workflow_tables() less investor_documents, whose publication is gated by grants.';

CREATE OR REPLACE FUNCTION content_public_keys(p_entity text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT CASE p_entity
    WHEN 'site_pages' THEN ARRAY[
      'id', 'slug', 'locale', 'page_type', 'template', 'parent_id', 'nav_visibility', 'title',
      'seo_title', 'seo_description', 'og_image_id', 'canonical_override', 'noindex',
      'breadcrumb_label', 'legal_kind', 'campaign_code', 'ref_code', 'default_store_behaviour',
      'expires_at', 'translation_group_id', 'fallback_to_en', 'version', 'published_at']
    WHEN 'site_page_sections' THEN ARRAY[
      'id', 'position', 'block_id', 'inline_content', 'is_visible', 'surface', 'anchor_id',
      'visible_locales', 'visible_from', 'visible_until']
    WHEN 'site_blocks' THEN ARRAY[
      'id', 'key', 'locale', 'reusable', 'kind', 'content', 'translation_group_id',
      'fallback_to_en', 'version', 'published_at']
    WHEN 'stories' THEN ARRAY[
      'id', 'slug', 'locale', 'title', 'body_md', 'image_id', 'couple_display_names', 'city',
      'met_year', 'pull_quote', 'photo_ids', 'tags', 'seo', 'translation_group_id',
      'fallback_to_en', 'version', 'published_at']
    WHEN 'careers_jobs' THEN ARRAY[
      'id', 'slug', 'title', 'team', 'location', 'employment_type', 'remote_policy',
      'description_md', 'summary', 'responsibilities', 'requirements', 'nice_to_have', 'benefits',
      'hiring_process', 'salary_min', 'salary_max', 'salary_currency', 'salary_period', 'city',
      'country', 'applicant_countries', 'apply_method', 'external_url', 'closes_at', 'seo',
      'version', 'published_at']
    WHEN 'press_items' THEN ARRAY[
      'id', 'slug', 'kind', 'title', 'outlet', 'url', 'summary', 'body_md', 'file_id', 'logo_id',
      'attachment_ids', 'published_on', 'seo', 'version', 'published_at']
    WHEN 'help_articles' THEN ARRAY[
      'id', 'category_id', 'slug', 'locale', 'title', 'summary', 'steps', 'body_md',
      'cta_label_key', 'cta_deep_link', 'is_popular', 'related_ids', 'applies_to_plans',
      'platforms', 'last_reviewed_at', 'translation_group_id', 'fallback_to_en', 'version',
      'published_at']
    WHEN 'legal_documents' THEN ARRAY[
      'id', 'kind', 'version', 'locale', 'title', 'short_version_md', 'body_md',
      'is_material_change', 'effective_at', 'change_summary', 'translation_group_id',
      'fallback_to_en', 'published_at']
    WHEN 'faqs' THEN ARRAY[
      'id', 'question', 'answer_md', 'locale', 'topics', 'sort', 'translation_group_id',
      'fallback_to_en', 'version', 'published_at']
    WHEN 'journal_articles' THEN ARRAY[
      'id', 'slug', 'locale', 'title', 'excerpt', 'category_id', 'tags', 'author_id',
      'hero_image_id', 'body', 'reading_time_min', 'related_ids', 'seo', 'medical_or_legal_review',
      'is_featured', 'translation_group_id', 'fallback_to_en', 'version', 'published_at']
    WHEN 'site_settings' THEN ARRAY['key', 'value', 'version']
    WHEN 'redirects' THEN ARRAY['from_path', 'to_target', 'code', 'locale', 'expires_at']
    WHEN 'countries' THEN ARRAY[
      'iso2', 'name_key', 'dial_code', 'emergency_number', 'emergency_number_verified',
      'is_launch_market', 'allows_international', 'default_locale', 'timezone_default',
      'default_market_status']
    WHEN 'journal_categories' THEN ARRAY['id', 'slug', 'name_key', 'sort']
    WHEN 'journal_authors' THEN ARRAY['id', 'name', 'role_key', 'photo_id']
    WHEN 'help_categories' THEN ARRAY['id', 'key', 'title_key', 'icon', 'deep_link', 'sort']
    WHEN 'media_library' THEN ARRAY[
      'id', 'storage_key', 'kind', 'mime_type', 'bytes', 'width', 'height', 'alt_text_key',
      'decorative', 'caption_key', 'credit', 'source_url', 'licence', 'licence_url',
      'focal_point', 'dark_variant_id', 'renditions', 'version']
  END
$$;
COMMENT ON FUNCTION content_public_keys(text) IS
  'P-0856 (TRX-630): the keys of each entity the website may show; every other key is dropped by content_public_row(). Null for any other entity. Pinned by change-set-0253.test.ts.';

CREATE OR REPLACE FUNCTION content_public_row(p_entity text, p_data jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_out jsonb;
BEGIN
  -- Every pinned key, null when the row has none, so each entity has one shape.
  SELECT coalesce(jsonb_object_agg(k, coalesce(p_data -> k, 'null'::jsonb)), '{}'::jsonb)
    INTO v_out
    FROM unnest(content_public_keys(p_entity)) AS k;
  IF p_entity = 'site_pages' THEN
    v_out := v_out || jsonb_build_object('sections', (
      SELECT coalesce(jsonb_agg(content_public_row('site_page_sections', s.value) ORDER BY s.ord),
                      '[]'::jsonb)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_data -> 'sections') = 'array'
                                       THEN p_data -> 'sections' ELSE '[]'::jsonb END)
             WITH ORDINALITY AS s(value, ord)));
  END IF;
  RETURN v_out;
END;
$$;
COMMENT ON FUNCTION content_public_row(text, jsonb) IS
  'P-0856 (TRX-630): a row or snapshot cut to content_public_keys(), a page''s sections cut the same way. {} for an entity with no list.';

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
      'SELECT %L::text, x.id::text, r.version, content_public_row(%L, r.data)
         FROM public.%I x
         JOIN public.content_revisions r ON r.id = x.live_revision_id
        WHERE x.live_revision_id IS NOT NULL %s %s
        ORDER BY x.id',
      t, t, t,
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
     ORDER BY m.id;
END;
$$;
COMMENT ON FUNCTION content_live_export(text) IS
  'P-0856 (TRX-630, TRX-021, TRX-023): the website build''s content for one locale: each live item''s published snapshot (never a draft; investors excluded; withdrawn stories never), site settings, unexpired redirects, countries, active categories and authors, ready public media; public keys only. Member API only (the route checks the build token first).';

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
     OR (p_entity_type = 'stories' AND v_row ->> 'withdrawn_at' IS NOT NULL) THEN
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
  'P-0856 (TRX-630, TRX-021; GAP-MOD15-02): one item''s working copy for a signed preview link: the export''s allowlist and public keys, investors excluded; null for an archived item, a withdrawn story, another locale, an unknown type or id. A page carries its current sections and the blocks they use. Member API only (the route checks the token''s signature and expiry first).';

REVOKE ALL ON FUNCTION content_export_tables() FROM PUBLIC;
REVOKE ALL ON FUNCTION content_public_keys(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION content_public_row(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION content_live_export(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION content_preview(text, uuid, text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION content_live_export(text) TO app_api;
    GRANT EXECUTE ON FUNCTION content_preview(text, uuid, text) TO app_api;
  END IF;
END $$;

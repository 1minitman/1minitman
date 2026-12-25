-- 0292 · P-0937 (TRX-712), MOD-15 rule 7, as ruled by api-coordinator on 24 Dec 2026.
-- Phase: expand; one function added, one replaced (0255's body, one call added), no table change.
--
-- Rule 7 [WEB §6.4-5]: a figure (`proof_stats`, `company_facts`, `cities.stats`) needs a source, an
-- `as_of` and an approver, and "a value older than 90 days is hidden at the next build". The build
-- reads `content_live_export` (0253, 0255), so the export hides it, value by value:
--   * `content_drop_stale_figures(entity, data)`: in a live block (or a page's inline section) of
--     kind `proof_trio`, every `proof_stats` value whose `as_of` is more than 90 days before today,
--     or missing, or not a date, is dropped; when none is left the key is dropped, never exported
--     empty. In the `company_facts` setting the same; when none is left the setting is not exported
--     at all (the function answers NULL and the export skips the row).
--   * `cities.stats` is not in the export (the website reads cities through `markets`), so there is
--     nothing to hide here; recorded in P-0937's entry.
-- `content_live_export` is 0255's body with each live item's and each setting's data passed through
-- the new function; nothing else changes.
--
-- Run notes
--   * Safe to run a second time.
--   * Down: re-run 0255's section 3 for `content_live_export`; DROP FUNCTION
--     content_drop_stale_figures(text, jsonb).

CREATE OR REPLACE FUNCTION content_stale_figure(p_item jsonb) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT NOT (jsonb_typeof(p_item -> 'as_of') = 'string'
              AND (p_item ->> 'as_of') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
              AND (p_item ->> 'as_of')::date >= current_date - 90)
$$;
COMMENT ON FUNCTION content_stale_figure(jsonb) IS
  'P-0937 (TRX-712, MOD-15 rule 7): a figure is stale when its as_of is missing, not a date, or more than 90 days before today.';

CREATE OR REPLACE FUNCTION content_fresh_figures(p_items jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(i.item ORDER BY i.n), '[]'::jsonb)
    FROM jsonb_array_elements(p_items) WITH ORDINALITY AS i(item, n)
   WHERE NOT content_stale_figure(i.item)
$$;
COMMENT ON FUNCTION content_fresh_figures(jsonb) IS
  'P-0937 (TRX-712, MOD-15 rule 7): the figures of a list that are not stale, in their order.';

CREATE OR REPLACE FUNCTION content_drop_stale_figures(p_entity text, p_data jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_out jsonb := p_data;
  v_sections jsonb := '[]'::jsonb;
  v_section jsonb;
  v_fresh jsonb;
BEGIN
  IF p_data IS NULL THEN
    RETURN NULL;
  END IF;
  -- A block, or a page's inline section, of kind proof_trio: its proof_stats.
  IF p_entity = 'site_blocks' AND v_out ->> 'kind' = 'proof_trio'
     AND jsonb_typeof(v_out -> 'content' -> 'proof_stats') = 'array' THEN
    v_fresh := content_fresh_figures(v_out -> 'content' -> 'proof_stats');
    v_out := CASE WHEN jsonb_array_length(v_fresh) = 0
                  THEN jsonb_set(v_out, '{content}', (v_out -> 'content') - 'proof_stats')
                  ELSE jsonb_set(v_out, '{content,proof_stats}', v_fresh) END;
  END IF;
  IF p_entity = 'site_pages' AND jsonb_typeof(v_out -> 'sections') = 'array' THEN
    FOR v_section IN SELECT s FROM jsonb_array_elements(v_out -> 'sections') AS s LOOP
      IF v_section -> 'inline_content' ->> 'kind' = 'proof_trio'
         AND jsonb_typeof(v_section -> 'inline_content' -> 'content' -> 'proof_stats') = 'array' THEN
        v_fresh := content_fresh_figures(v_section -> 'inline_content' -> 'content' -> 'proof_stats');
        v_section := CASE WHEN jsonb_array_length(v_fresh) = 0
          THEN jsonb_set(v_section, '{inline_content,content}',
                         (v_section -> 'inline_content' -> 'content') - 'proof_stats')
          ELSE jsonb_set(v_section, '{inline_content,content,proof_stats}', v_fresh) END;
      END IF;
      v_sections := v_sections || jsonb_build_array(v_section);
    END LOOP;
    v_out := jsonb_set(v_out, '{sections}', v_sections);
  END IF;
  -- The company_facts setting: not exported at all once every fact is stale.
  IF p_entity = 'site_settings' AND v_out ->> 'key' = 'company_facts'
     AND jsonb_typeof(v_out -> 'value') = 'array' THEN
    v_fresh := content_fresh_figures(v_out -> 'value');
    IF jsonb_array_length(v_fresh) = 0 THEN
      RETURN NULL;
    END IF;
    v_out := jsonb_set(v_out, '{value}', v_fresh);
  END IF;
  RETURN v_out;
END;
$$;
COMMENT ON FUNCTION content_drop_stale_figures(text, jsonb) IS
  'P-0937 (TRX-712, MOD-15 rule 7): a live proof_trio''s proof_stats (a block''s or a page''s inline section''s) and the company_facts setting lose every figure whose as_of is missing or older than 90 days; an emptied proof_stats is dropped, an emptied company_facts is NULL (not exported). Called by content_live_export() as its owner.';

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
     ORDER BY m.id;
END;
$$;

COMMENT ON FUNCTION content_live_export(text) IS
  'P-0856 (TRX-630, TRX-021, TRX-023): the website build''s content for one locale: each live item''s published snapshot (never a draft; investors excluded; withdrawn stories never), site settings, unexpired redirects, countries, active categories and authors, ready public media; public keys only. P-0857 (TRX-631, 0255): a hero or Open Graph image that is no longer usable is null, and an image or illustration is listed only once processed. P-0937 (TRX-712, 0292, MOD-15 rule 7): a figure older than 90 days, or with no as_of, is hidden. Member API only (the route checks the build token first).';

REVOKE ALL ON FUNCTION content_stale_figure(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION content_fresh_figures(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION content_drop_stale_figures(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION content_live_export(text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION content_live_export(text) TO app_api;
  END IF;
END $$;

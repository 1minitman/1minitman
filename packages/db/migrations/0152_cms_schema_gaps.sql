-- 0152 · MOD-15-DB-01 (P-0553; TRX-338): the CMS and public website module's accepted schema gaps
-- not yet applied.
--
-- 1. A page's publish snapshot holds its sections (GAP-MOD15-01; TRX-023): `content_snapshot()`
--    adds the `site_page_sections` rows, in position order, to a `site_pages` snapshot, so the
--    live revision keeps what the page showed and the content export reads sections from it.
--    Every other workflow table's snapshot is unchanged (`to_jsonb(NEW)`).
-- 2. Block kinds (GAP-MOD15-03; TRX-088): `family_strip` (W26 About) joins the `site_blocks.kind`
--    CHECK. `requirements`, `availability` and `open_app_hint` (W23) fold into `download_panel`
--    content, and `support_resources` (W21) is left out until Trust and Safety verify the
--    resources, so neither needs DDL.
-- 3. Slugs and SEO for routed collections (GAP-MOD15-04; TRX-088): `press_items` and
--    `investor_documents` gain `slug` (unique, the site's slug form) for `/press/{slug}` and
--    `/investors/updates/{slug}`, and these two with `stories` and `careers_jobs` gain `seo`
--    (jsonb, the shape `journal_articles.seo` has). A slug change after publish leaves a 301, as
--    for pages, stories, careers and the journal (`site_slug_redirect()`); the first slug given to
--    an older row (NULL before) leaves none.
-- 4. Jobs (GAP-MOD15-14, GAP-MOD15-16; TRX-058): `cms.media.process` (on upload complete; takes a
--    media id, so not runnable from the Jobs page) and `site.rebuild` (daily and at section
--    windows; no cron until its worker task, like the other daily jobs) are catalogued, and
--    `waitlist.purge` names its second rule: entries without a marketing opt-in are deleted 30
--    days after the launch message. Both new jobs are pending in the worker until their handlers.
-- 5. Constants (GAP-MOD15-11; TRX-052): `cms.preview_link_days` (7, [ADM A28]) and
--    `cms.stat_max_age_days` (90, [WEB §6.4]), group `site`, not public.
--
-- Not here: `waitlist.invite_valid_days` has no sourced value (TRX-101, awaiting the owner);
-- templates W09 to W12 are MOD-11's (TRX-059); English only for careers, press and investors at
-- launch (GAP-MOD15-06, owner decision); row-level policies (GAP-MOD15-18) and the slug a press
-- item or investor update needs to publish (GAP-MOD15-19) are raised for follow-ups.
--
-- Run notes
--   * Adds nullable columns and columns with constant defaults, widens one CHECK, replaces one
--     trigger function and adds two triggers; no data changes beyond catalogue rows. Safe on a
--     live database. Re-running is safe (IF NOT EXISTS, OR REPLACE, ON CONFLICT, guarded UPDATE).
--   * Down: restore 0001's `content_snapshot()`; drop the two triggers, the `slug` and `seo`
--     columns and the two job rows and two keys; restore 0001's kind CHECK (no `family_strip`
--     block may exist) and the `waitlist.purge` description.

-- 1 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION content_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_first boolean; v_data jsonb;
BEGIN
  IF NEW.status <> 'published' THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN v_first := true;
  ELSE v_first := (OLD.status IS DISTINCT FROM 'published' OR OLD.version IS DISTINCT FROM NEW.version);
  END IF;
  IF v_first THEN
    v_data := to_jsonb(NEW);
    IF TG_TABLE_NAME = 'site_pages' THEN                                -- TRX-023
      v_data := v_data || jsonb_build_object('sections',
        (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.position), '[]'::jsonb)
           FROM site_page_sections s WHERE s.page_id = NEW.id));
    END IF;
    INSERT INTO content_revisions (id, entity_type, entity_id, version, kind, status, data, created_by)
    SELECT coalesce(NEW.live_revision_id, uuid_v7()), TG_TABLE_NAME, NEW.id::text, coalesce(max(r.version), 0) + 1, 'publish', 'published', v_data,   -- v3.4 B2 id = live_revision_id
           coalesce(NEW.published_by, NEW.approved_by)
      FROM content_revisions r WHERE r.entity_type = TG_TABLE_NAME AND r.entity_id = NEW.id::text;
  END IF;
  RETURN NULL;
END $$;
COMMENT ON FUNCTION content_snapshot() IS 'v3.1 AFTER INSERT OR UPDATE: writes an immutable publish snapshot to content_revisions whenever an item becomes published (or a published item gets a new version). A site_pages snapshot also holds its site_page_sections rows under "sections", in position order (TRX-023, migration 0152).';

-- 2 ------------------------------------------------------------------------------------------
ALTER TABLE site_blocks DROP CONSTRAINT IF EXISTS site_blocks_kind_check;
ALTER TABLE site_blocks ADD CONSTRAINT site_blocks_kind_check CHECK (kind = ANY (ARRAY[
  'hero_promise', 'proof_trio', 'intro_ring_explainer', 'feature_list', 'promise_band',
  'plans_teaser', 'plan_cards', 'plan_compare_table', 'billing_facts', 'black_badge_explainer',
  'stories_teaser', 'city_strip', 'press_logos', 'faq_list', 'cta_band', 'download_panel',
  'interest_tiles', 'circle_invite', 'page_header', 'rich_text', 'media_feature', 'steps_timeline',
  'timeline', 'glossary', 'values_list', 'team_grid', 'emergency_numbers', 'tips_list', 'cta_pair',
  'help_links', 'offer_claim', 'waitlist_form', 'newsletter_signup', 'form_embed', 'job_list',
  'investor_updates_list', 'facts_box', 'documents_on_request', 'disclaimer', 'media_kit',
  'legal_document_view', 'hero', 'proof_strip', 'how_it_works', 'interests', 'plans', 'stories',
  'circle', 'get_the_app', 'faq', 'cta', 'image', 'footer', 'family_strip'
]::text[]));

-- 3 ------------------------------------------------------------------------------------------
ALTER TABLE press_items
  ADD COLUMN IF NOT EXISTS slug text UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,80}$'),
  ADD COLUMN IF NOT EXISTS seo jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE investor_documents
  ADD COLUMN IF NOT EXISTS slug text UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,80}$'),
  ADD COLUMN IF NOT EXISTS seo jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS seo jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE careers_jobs ADD COLUMN IF NOT EXISTS seo jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN press_items.slug IS 'The /press/{slug} route; a change after publish leaves a 301 (TRX-088, migration 0152).';
COMMENT ON COLUMN investor_documents.slug IS 'The /investors/updates/{slug} route; a change after publish leaves a 301 (TRX-088, migration 0152).';
COMMENT ON COLUMN press_items.seo IS 'SEO fields as journal_articles.seo has them (TRX-088, migration 0152).';
COMMENT ON COLUMN investor_documents.seo IS 'SEO fields as journal_articles.seo has them (TRX-088, migration 0152).';
COMMENT ON COLUMN stories.seo IS 'SEO fields as journal_articles.seo has them (TRX-088, migration 0152).';
COMMENT ON COLUMN careers_jobs.seo IS 'SEO fields as journal_articles.seo has them (TRX-088, migration 0152).';

DROP TRIGGER IF EXISTS trg_press_slug ON press_items;
CREATE TRIGGER trg_press_slug AFTER UPDATE OF slug ON press_items
  FOR EACH ROW WHEN (OLD.slug IS NOT NULL) EXECUTE FUNCTION site_slug_redirect('/press/');
DROP TRIGGER IF EXISTS trg_investor_documents_slug ON investor_documents;
CREATE TRIGGER trg_investor_documents_slug AFTER UPDATE OF slug ON investor_documents
  FOR EACH ROW WHEN (OLD.slug IS NOT NULL) EXECUTE FUNCTION site_slug_redirect('/investors/updates/');

-- 4 ------------------------------------------------------------------------------------------
INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
  ('cms.media.process', 'on upload complete',
   'Scan, strip EXIF, sanitise SVG and build AVIF / WebP renditions for media_library',
   'A29', false, false, true, 'WEB §6.5; TRX-058; P-0553', NULL),
  ('site.rebuild', 'daily and at section windows',
   'Rebuild the website when a section window or a stat age passes',
   'A28', true, false, true, 'WEB §6.7; TRX-058; P-0553', NULL)
ON CONFLICT (name) DO NOTHING;

UPDATE worker_jobs
   SET description = 'Delete unconfirmed waitlist entries after 7 days, and entries without a marketing opt-in 30 days after the launch message (TRX-058)'
 WHERE name = 'waitlist.purge'
   AND description = 'Delete unconfirmed waitlist entries after 7 days';

-- 5 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, unit, group_key) VALUES
  ('cms.preview_link_days', '7', 'int', 'Life of a signed CMS preview link', false, 'A28', 'days', 'site'),
  ('cms.stat_max_age_days', '90', 'int', 'Age after which a sourced number is hidden on the website', false, 'WEB §6.4', 'days', 'site')
ON CONFLICT (key) DO NOTHING;

-- 0156 · A routed press release or investor update publishes only with its slug
-- (MOD-15-DB-followup-publish-slug, P-0557; TRX-342; GAP-MOD15-19, coordinator 15 Dec 2026).
--
-- 0152 (TRX-088) gave press_items and investor_documents a nullable slug for the routes
-- /press/{slug} and /investors/updates/{slug}. Only some rows have a page: a press release
-- ([WEB W29]: title, date, summary, body, attachments) and a public investor update. Coverage
-- links to the outlet's URL (W15, W29; rule 16), a kit item is a file (media_kit), and a gated
-- document has no public URL (rule 17); none of them needs a slug.
--
-- 1. press_items: a published release has a slug (ck_press_items_published_slug).
-- 2. investor_documents: a published public update has a slug
--    (ck_investor_documents_published_slug).
--
-- Run notes
--   * Each CHECK is added and validated at once, so every environment has the same schema
--     (coordinator, 15 Dec 2026). No CMS content exists on staging or production; a database
--     holding a published release or public update without a slug fails here, loudly, rather
--     than differing silently: give those rows a slug and run it again.
--   * Validation scans the two tables (small) under their lock.
--   * Safe to run a second time.
--   * Down: ALTER TABLE press_items DROP CONSTRAINT ck_press_items_published_slug; ALTER TABLE
--     investor_documents DROP CONSTRAINT ck_investor_documents_published_slug.

ALTER TABLE press_items DROP CONSTRAINT IF EXISTS ck_press_items_published_slug;
ALTER TABLE press_items ADD CONSTRAINT ck_press_items_published_slug
  CHECK (status <> 'published' OR kind <> 'release' OR slug IS NOT NULL);

ALTER TABLE investor_documents DROP CONSTRAINT IF EXISTS ck_investor_documents_published_slug;
ALTER TABLE investor_documents ADD CONSTRAINT ck_investor_documents_published_slug
  CHECK (status <> 'published' OR kind <> 'update' OR visibility <> 'public' OR slug IS NOT NULL);

COMMENT ON CONSTRAINT ck_press_items_published_slug ON press_items IS
  'A published release has a slug for /press/{slug}; coverage and kit rows have no page. TRX-342, migration 0156.';
COMMENT ON CONSTRAINT ck_investor_documents_published_slug ON investor_documents IS
  'A published public update has a slug for /investors/updates/{slug}; gated and on-request documents have no URL. TRX-342, migration 0156.';

-- 0354 · MOD-15 delete-safe authorship on the content tables, and the waitlist's city (P-1315;
-- TRX-1089; GAP-MOD15-17; TRX-288; coordinator, 30 Dec 2026). The same fix as 0353 made for the
-- legal tables, 0206 for MOD-14 and 0105 for MOD-09.
--
-- A foreign key ON DELETE SET NULL on a column that a CHECK forbids from being null in the row's
-- state turns the referenced row's DELETE into an error, half-way. TRX-288's rule: RESTRICT where
-- the referenced row is a record that must stay. Read from a freshly migrated database, these are
-- the 15 such keys on MOD-15's tables:
--
-- 1-14. The content workflow's approver and native reviewer on careers_jobs, faqs,
--    investor_documents, journal_articles, press_items, site_blocks, site_pages and stories
--    (`ck_<table>_wf_approved` requires an approver on an approved or scheduled item;
--    `ck_<table>_wf_native` pairs native_reviewed_by with native_reviewed_at), and
--    journal_articles.reviewer_id (a medical or legal article that is approved, scheduled or
--    published names its reviewer). An admin who approved or reviewed content is deactivated,
--    not deleted (TRX-285; MOD-01), and the item keeps who approved it.
-- 15. waitlist_entries.city_id. The entry needs a city or a city text; an entry that chose a city
--    from the catalogue keeps it, so a city that waitlist entries name cannot be deleted.
--
-- Not changed: the workflow's other admin columns carry no such CHECK and stay SET NULL.
--
-- Run notes
--   * No data changes: every row that passes the old keys passes the new ones.
--   * The keys are added NOT VALID and validated in their own statements, so the tables are not
--     held under an exclusive lock while their rows are checked.
--   * Safe to run a second time.

-- 1 -------------------------------------------------------------------------------------------
ALTER TABLE careers_jobs DROP CONSTRAINT IF EXISTS careers_jobs_approved_by_fkey;
ALTER TABLE careers_jobs ADD CONSTRAINT careers_jobs_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE careers_jobs VALIDATE CONSTRAINT careers_jobs_approved_by_fkey;

-- 2 -------------------------------------------------------------------------------------------
ALTER TABLE faqs DROP CONSTRAINT IF EXISTS faqs_approved_by_fkey;
ALTER TABLE faqs ADD CONSTRAINT faqs_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE faqs VALIDATE CONSTRAINT faqs_approved_by_fkey;

-- 3 -------------------------------------------------------------------------------------------
ALTER TABLE faqs DROP CONSTRAINT IF EXISTS faqs_native_reviewed_by_fkey;
ALTER TABLE faqs ADD CONSTRAINT faqs_native_reviewed_by_fkey
  FOREIGN KEY (native_reviewed_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE faqs VALIDATE CONSTRAINT faqs_native_reviewed_by_fkey;

-- 4 -------------------------------------------------------------------------------------------
ALTER TABLE investor_documents DROP CONSTRAINT IF EXISTS investor_documents_approved_by_fkey;
ALTER TABLE investor_documents ADD CONSTRAINT investor_documents_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE investor_documents VALIDATE CONSTRAINT investor_documents_approved_by_fkey;

-- 5 -------------------------------------------------------------------------------------------
ALTER TABLE journal_articles DROP CONSTRAINT IF EXISTS journal_articles_approved_by_fkey;
ALTER TABLE journal_articles ADD CONSTRAINT journal_articles_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE journal_articles VALIDATE CONSTRAINT journal_articles_approved_by_fkey;

-- 6 -------------------------------------------------------------------------------------------
ALTER TABLE journal_articles DROP CONSTRAINT IF EXISTS journal_articles_native_reviewed_by_fkey;
ALTER TABLE journal_articles ADD CONSTRAINT journal_articles_native_reviewed_by_fkey
  FOREIGN KEY (native_reviewed_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE journal_articles VALIDATE CONSTRAINT journal_articles_native_reviewed_by_fkey;

-- 7 -------------------------------------------------------------------------------------------
ALTER TABLE journal_articles DROP CONSTRAINT IF EXISTS journal_articles_reviewer_id_fkey;
ALTER TABLE journal_articles ADD CONSTRAINT journal_articles_reviewer_id_fkey
  FOREIGN KEY (reviewer_id) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE journal_articles VALIDATE CONSTRAINT journal_articles_reviewer_id_fkey;

-- 8 -------------------------------------------------------------------------------------------
ALTER TABLE press_items DROP CONSTRAINT IF EXISTS press_items_approved_by_fkey;
ALTER TABLE press_items ADD CONSTRAINT press_items_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE press_items VALIDATE CONSTRAINT press_items_approved_by_fkey;

-- 9 -------------------------------------------------------------------------------------------
ALTER TABLE site_blocks DROP CONSTRAINT IF EXISTS site_blocks_approved_by_fkey;
ALTER TABLE site_blocks ADD CONSTRAINT site_blocks_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE site_blocks VALIDATE CONSTRAINT site_blocks_approved_by_fkey;

-- 10 ------------------------------------------------------------------------------------------
ALTER TABLE site_blocks DROP CONSTRAINT IF EXISTS site_blocks_native_reviewed_by_fkey;
ALTER TABLE site_blocks ADD CONSTRAINT site_blocks_native_reviewed_by_fkey
  FOREIGN KEY (native_reviewed_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE site_blocks VALIDATE CONSTRAINT site_blocks_native_reviewed_by_fkey;

-- 11 ------------------------------------------------------------------------------------------
ALTER TABLE site_pages DROP CONSTRAINT IF EXISTS site_pages_approved_by_fkey;
ALTER TABLE site_pages ADD CONSTRAINT site_pages_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE site_pages VALIDATE CONSTRAINT site_pages_approved_by_fkey;

-- 12 ------------------------------------------------------------------------------------------
ALTER TABLE site_pages DROP CONSTRAINT IF EXISTS site_pages_native_reviewed_by_fkey;
ALTER TABLE site_pages ADD CONSTRAINT site_pages_native_reviewed_by_fkey
  FOREIGN KEY (native_reviewed_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE site_pages VALIDATE CONSTRAINT site_pages_native_reviewed_by_fkey;

-- 13 ------------------------------------------------------------------------------------------
ALTER TABLE stories DROP CONSTRAINT IF EXISTS stories_approved_by_fkey;
ALTER TABLE stories ADD CONSTRAINT stories_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE stories VALIDATE CONSTRAINT stories_approved_by_fkey;

-- 14 ------------------------------------------------------------------------------------------
ALTER TABLE stories DROP CONSTRAINT IF EXISTS stories_native_reviewed_by_fkey;
ALTER TABLE stories ADD CONSTRAINT stories_native_reviewed_by_fkey
  FOREIGN KEY (native_reviewed_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE stories VALIDATE CONSTRAINT stories_native_reviewed_by_fkey;

-- 15 ------------------------------------------------------------------------------------------
ALTER TABLE waitlist_entries DROP CONSTRAINT IF EXISTS waitlist_entries_city_id_fkey;
ALTER TABLE waitlist_entries ADD CONSTRAINT waitlist_entries_city_id_fkey
  FOREIGN KEY (city_id) REFERENCES cities(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE waitlist_entries VALIDATE CONSTRAINT waitlist_entries_city_id_fkey;

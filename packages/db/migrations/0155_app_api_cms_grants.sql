-- 0155 · The member API loses the CMS tables (MOD-15-DB-followup-app-api-cms-grants, P-0556;
-- TRX-341; GAP-MOD15-18, coordinator 15 Dec 2026). Phase: contract; grants only, no data.
--
-- roles.sql's blanket table grant gave the member and public API login (app_api) SELECT, INSERT,
-- UPDATE and DELETE on every CMS table but waitlist_entries (DELETE and UPDATE aside on
-- content_revisions), with no row-level security: job applications, story consents, investor
-- document grants, every draft, the publish runs and the revisions. The CMS is written by the admin
-- API and read by the worker and the admin API. Develop and every open pull request were searched
-- (15 Dec 2026) for a read of these tables as app_api: the one found is below; the website's
-- content comes through TRX-021's export when it is built.
--
-- 1. app_api: every privilege revoked on the 20 CMS tables and on the view v_content_queue (the
--    A28 publishing queue over the drafts, read with its owner's rights).
-- 2. One read stays, because it is in use: the member help reads (MOD-14-API-01, #530) serve a
--    published help article from its live snapshot in content_revisions. app_api gets SELECT on
--    content_revisions back, under row-level security: the policy content_revisions_public_read
--    shows it publish snapshots of published items of an allowlisted entity type only. The
--    allowlist is what a member or public route reads today: help_articles. A published item
--    whose publication is not public (an investor document is gated by its grants) is never on
--    it; each later public route adds its entity type in its own migration, with its reason.
-- 3. app_admin_api, app_worker and app_backup keep theirs; they bypass row-level security.
--
-- The CMS triggers (content_workflow_guard, content_snapshot, site_slug_redirect,
-- redirects_no_chain) run with the caller's grants and fire only on a write to a CMS table, which
-- app_api can no longer make. waitlist_count_outside() runs as its owner and returns a count only.
--
-- roles.sql repeats these lines after its blanket grant, so a roles run never widens them again.
--
-- Run notes
--   * Safe on a live database: REVOKEs only; no table rewrite, no lock beyond the catalogue's.
--   * Safe to run a second time.
--   * Enabling row-level security on content_revisions affects app_api only: the other logins
--     bypass it and the owner is not forced.
--   * Down: DROP POLICY content_revisions_public_read; ALTER TABLE content_revisions DISABLE ROW
--     LEVEL SECURITY; GRANT SELECT, INSERT, UPDATE, DELETE ON the 20 tables and v_content_queue TO
--     app_api, then REVOKE UPDATE, DELETE ON content_revisions and REVOKE ALL ON waitlist_entries
--     again.

-- On a fresh cluster the app roles come later (`pnpm db:roles`, which applies the same lines).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    REVOKE ALL ON site_pages, site_page_sections, site_blocks, media_library, redirects,
      content_revisions, cms_publish_runs, faqs, stories, story_consents, careers_jobs,
      job_applications, investor_documents, investor_document_grants, press_items,
      journal_articles, journal_categories, journal_authors, waitlist_entries,
      web_redirects_daily, v_content_queue
    FROM app_api;
    GRANT SELECT ON content_revisions TO app_api;
    -- The policy names the role, so it is made only where the role exists; on a fresh cluster
    -- roles.sql makes the same policy once it has made the role (CI migrates before roles).
    DROP POLICY IF EXISTS content_revisions_public_read ON content_revisions;
    EXECUTE $policy$
      CREATE POLICY content_revisions_public_read ON content_revisions FOR SELECT TO app_api
        USING (kind = 'publish' AND status = 'published' AND entity_type IN ('help_articles'))
    $policy$;
    EXECUTE $comment$
      COMMENT ON POLICY content_revisions_public_read ON content_revisions IS
        'The member and public API reads publish snapshots of published items whose publication is public, by entity type: help_articles (MOD-14 member help, #530). Each later public route adds its type in its own migration. TRX-341, migration 0155.'
    $comment$;
  END IF;
END $$;

ALTER TABLE content_revisions ENABLE ROW LEVEL SECURITY;

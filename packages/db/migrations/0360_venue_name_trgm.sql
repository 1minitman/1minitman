-- 0360 · P-1350 (TRX-1125; GAP-MOD13-15), as assigned by api-coordinator on 31 Dec 2026.
-- Phase: expand; one extension and one partial index. No data change, no grant change.
--
-- `GET /v1/venues?q` (MOD-13-API-02, P-0549; TRX-334) lists the active venues whose name contains
-- `q`, case-insensitive and literal (`v.is_active AND v.name ILIKE '%q%'`, venues-store.ts). No
-- index served that match: 0001 gives `venues` only idx_venues_loc and idx_venues_city, so the
-- search read every active venue (GAP-MOD13-15), fine for the curated starter set but not for a
-- Places import.
--
-- 1. pg_trgm. Created like 0001's PostGIS, citext and pgcrypto (`IF NOT EXISTS`, the default
--    schema). It is a trusted contrib extension (PostgreSQL 13+), so a login that may CREATE in
--    the database creates it without superuser; Neon lists it among its supported extensions, and
--    the hosted migration login is the Neon owner that already creates 0001's three. Its functions
--    are the extension's (pg_depend 'e'), so 0326's PUBLIC revoke and the app_api function map do
--    not cover them; the app logins call none of them (an operator class is not called by them).
-- 2. idx_venues_name_trgm: GIN `gin_trgm_ops` on `venues (name) WHERE is_active`, the search's own
--    predicate, so inactive venues are not indexed. `venues` has no row-level security, so app_api
--    reaches the index (venues-store.integration.test.ts proves the plan as app_api).
--    `fastupdate = off`: venues are written rarely (curation, a Places import) and searched often.
--    With GIN's default pending list, rows written since the last vacuum sit unindexed in that
--    list, every search scans it, and the planner prices the index above a sequential scan (seen
--    on 4,000 freshly inserted venues: a Seq Scan until VACUUM; with fastupdate off, the Bitmap
--    Index Scan at once). Each write updates the index directly instead.
--
-- Run notes
--   * Safe on a live database: a GIN build on a small curated table. CREATE INDEX (not
--     CONCURRENTLY: the runner runs each file in a transaction) holds a SHARE lock on venues while
--     it builds, which blocks venue writes, not reads.
--   * Safe to run a second time (IF NOT EXISTS on both statements).
--   * No statement names a role.
--   * After this file, regenerate packages/db/src/generated/migrations.ts
--     (`pnpm db:migrations-manifest`).
--   * Down: DROP INDEX idx_venues_name_trgm; DROP EXTENSION pg_trgm (when nothing else uses it).

-- 1 ------------------------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2 ------------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_venues_name_trgm ON venues USING gin (name gin_trgm_ops)
  WITH (fastupdate = off) WHERE is_active;

COMMENT ON INDEX idx_venues_name_trgm IS
  'P-1350 (GAP-MOD13-15, TRX-1125): the venue search matches q anywhere in an active venue name (ILIKE %q%).';

-- MOD-06-DB-01 (P-0408; TRX-102; GAP-MOD06-01, GAP-MOD06-03).
--
-- Two small schema additions TRX-102 accepted for MOD-06's own migration:
--
-- 1. `badge_applications.trigger_surface` takes the three entries to B0 the baseline's CHECK
--    misses: MF1 (`maybe_match`), MF6 (`spotlight`) and PM4 (`verification_status`), the values
--    GAP-MOD06-01 names. Until now those entries were stored as NULL (TRX-102).
-- 2. `liveness_sessions.badge_application_id`: the application a face-check session belongs to,
--    so tries are counted per application (needs fix on `face_check`, forced re-verification).
--    `verification_records` already has this link. ON DELETE SET NULL, as there.
--
-- No config rows: GAP-MOD06-02's two reminder keys were seeded by TRX-051 (migration 0007); the
-- auto-decision and B4 photo thresholds are owner values (TRX-101), so code defaults apply until
-- the owner supplies them.
--
-- Run notes
--   * Additive; safe on a live database. The CHECK is replaced in one transaction: every value the
--     old one allowed is still allowed. The new column is nullable, so no rewrite.
--   * Down: drop the index and column; restore the eight-value CHECK (after setting the three new
--     values to NULL).

ALTER TABLE badge_applications DROP CONSTRAINT badge_applications_trigger_surface_check;
ALTER TABLE badge_applications ADD CONSTRAINT badge_applications_trigger_surface_check
  CHECK (trigger_surface IN ('like','somewhat','open_profile','chat','likes_tab','banner',
                             'daily_limit','help_article','maybe_match','spotlight',
                             'verification_status'));

ALTER TABLE liveness_sessions
  ADD COLUMN badge_application_id uuid REFERENCES badge_applications(id) ON DELETE SET NULL;
CREATE INDEX idx_liveness_application ON liveness_sessions (badge_application_id)
  WHERE badge_application_id IS NOT NULL;
COMMENT ON COLUMN liveness_sessions.badge_application_id IS
  'The application the session belongs to, for tries per application (GAP-MOD06-03, TRX-102)';

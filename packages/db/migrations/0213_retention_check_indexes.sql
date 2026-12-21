-- 0213 · MOD-16-API-05c, the A36 retention compliance checks (P-0704; TRX-482; GAP-MOD16-57;
-- coordinator rulings of 20 Dec 2026). Phase: expand. Merges after 0212 (#693).
--
-- Each compliance check of `GET /admin/v1/privacy/retention` is one indexed count. Two had no
-- index to read and would scan their table; each gets a partial index over exactly the rows the
-- check counts:
--   * idx_liveness_video_due: liveness sessions whose video is not yet deleted, by age (check
--     `liveness_videos_overdue`; DB-06 §5 row 1, "max 30 days");
--   * idx_checkins_location_kept: check-ins still holding a location, by meet-up (check
--     `checkin_locations_overdue`, joined to meetups by its key; DB-06 §5 row 9, "30 days after
--     the meet-up").
-- The tables are small before launch, so a plain CREATE INDEX (not CONCURRENTLY) is fine
-- (coordinator, 20 Dec 2026).
--
-- Run notes
--   * No data changes. Safe to run a second time.

CREATE INDEX IF NOT EXISTS idx_liveness_video_due ON liveness_sessions (created_at)
  WHERE video_deleted_at IS NULL;
COMMENT ON INDEX idx_liveness_video_due IS
  'A36 retention check liveness_videos_overdue (0213, P-0704): sessions whose video is not yet deleted, by age.';

CREATE INDEX IF NOT EXISTS idx_checkins_location_kept ON safety_checkins (meetup_id)
  WHERE last_coarse_location IS NOT NULL;
COMMENT ON INDEX idx_checkins_location_kept IS
  'A36 retention check checkin_locations_overdue (0213, P-0704): check-ins still holding a location, by meet-up.';

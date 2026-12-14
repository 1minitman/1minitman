-- 0057 · Member 360 overview length (MOD-05-API-03a, P-0400; GAP-MOD05-11, coordinator 12 Dec 2026).
-- Phase: expand; one remote_config row, nothing else.
--
-- The A10 overview shows the member's "last 10 timeline items" ([ADM A10]); the spec fixes the
-- 10 as a constant with no config key. Rule 3 (everything is admin-managed) makes it a key:
--
-- 1. `admin.member360_overview_items` = 10 (A10): how many of the newest timeline items the
--    overview of `GET /admin/v1/members/{id}` carries. Bounded 1–25: one item at least, and no
--    more than one page of a Member 360 section (25), so the overview never becomes the timeline
--    tab. The bounds are this migration's choice, not the spec's. Not public: only the admin API
--    reads it.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time: a value already set is kept (ON CONFLICT DO NOTHING).
--   * Down: delete the key.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('admin.member360_overview_items', '10', 'int', 'How many of the newest timeline items the Member 360 overview shows', false, 'A10', 1, 25, 'items', 'admin')
ON CONFLICT (key) DO NOTHING;

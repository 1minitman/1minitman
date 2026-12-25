-- 0283 · P-1001 (TRX-777; P-0999's survey; GAP-MOD18-05, GAP-MOD14-21, GAP-MOD15-11): the keys that
-- plans and gaps name but no migration seeded. Phase: expand; data only.
--
-- GAP-MOD18-05 (settled by TRX-052) names four analytics keys, all non-public, group `analytics`.
-- They are seeded at the values the code uses today, so nothing changes until an admin edits them:
--   * `analytics.min_cell_size` (10): rule 12's small-cell threshold. Bounds 5..100 (the gap's
--     "min 5": a smaller threshold would name people).
--   * `analytics.mau_window_days` (30): the MAU window. Bounds 1..90 (MAX_RANGE_DAYS).
--   * `analytics.funnel_windows_days` ([7,30,90]): the funnel windows offered. It narrows the
--     contract's 7, 30 and 90 and never widens them (coordinator, 25 Dec 2026).
--   * `stats.refresh_minutes`: each analytics view's refresh cadence in minutes, as the worker
--     refreshes them today; a cadence must be 5, 10, 15, 20, 30 or 60.
-- Two keys are read but have no value in any source, so they are seeded unset (JSON null), which
-- the readers already treat as "not set" (coordinator, 25 Dec 2026). Their owner values stay with
-- the existing gaps:
--   * `help.min_votes_for_rate` (GAP-MOD14-21): unset, the helpful rate stays hidden. Bounds 1..1000.
--   * `waitlist.invite_valid_days` (GAP-MOD15-11): unset, invites answer 503. Bounds 1..90.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the six keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('analytics.min_cell_size', '10', 'int',
   'Members a cell must count before its value is shown; fewer show as suppressed (rule 12)',
   false, 'TRX-777', 5, 100, 'members', 'analytics'),
  ('analytics.mau_window_days', '30', 'int',
   'Days of the monthly-active-members window, ending on the day read',
   false, 'TRX-777', 1, 90, 'days', 'analytics'),
  ('analytics.funnel_windows_days', '[7, 30, 90]', 'json',
   'Funnel windows (days) the console may ask for: any of 7, 30 and 90; other numbers are ignored',
   false, 'TRX-777', NULL, NULL, NULL, 'analytics'),
  ('stats.refresh_minutes',
   '{"mv_moderation_sla": 5, "mv_admin_daily_kpis": 15, "mv_admin_daily_kpis_by_country": 15, "mv_revenue_daily": 15, "mv_city_weekly_joins": 60, "mv_active_users_daily": 60}',
   'json',
   'Minutes between refreshes of each analytics view: 5, 10, 15, 20, 30 or 60; a view left out keeps its default',
   false, 'TRX-777', NULL, NULL, NULL, 'analytics'),
  ('help.min_votes_for_rate', 'null', 'int',
   'Helpful votes an article needs before its helpful rate shows; not set: the rate stays hidden (GAP-MOD14-21)',
   false, 'TRX-777', 1, 1000, 'votes', 'support'),
  ('waitlist.invite_valid_days', 'null', 'int',
   'Days a beta invite from the waitlist stays valid; not set: invites are off (GAP-MOD15-11)',
   false, 'TRX-777', 1, 90, 'days', 'cms')
ON CONFLICT (key) DO NOTHING;

-- 0328 · MOD-00 follow-up (P-1089, TRX-865; P-1082 survey #6, #15, #16; OPS-06; MOD-13-OPS-01):
-- the availability SLO and its burn alerts, the fleet 5xx spike, the MFA-gap and DEFAULT-partition
-- checks, and the `checkin.escalate` staleness alert. Phase: expand; data only.
--
-- Coordinator rulings (26 Dec 2026), seeded as admin-tunable keys (not null):
--   * Availability SLO 99.9% over 30 days, every API surface, without the probe routes (`/health`,
--     `/ready`, `/health/worker`) and without 429 answers. Burn rate = the error ratio over a
--     window / (1 - target). Fast: over 14.4x on both the 60-minute and the 5-minute window
--     (`slo.burn`, priority 1). Slow: over 6x on both the 360-minute and the 30-minute window
--     (`slo.burn`, priority 2). Neither fires unless the long window holds at least
--     `alerts.slo.min_requests` (50) requests, 429s out (coordinator ruling, 27 Dec 2026).
--   * Fleet 5xx spike (OPS-06): over 2% of the requests of 5 minutes with at least 50 requests,
--     or over 3x the previous hour's rate with at least 50 requests (`api.error_spike`, priority 1).
--   * `checkin.escalate` staleness: no completed run for 3 minutes (MOD-13:416) raises
--     `safety.checkin_escalate_stale` (priority 1), even when the job is switched off.
--   * For P-1099 (TRX-873, no migration of its own), seeded here: the latency budgets (p95 reads
--     200 ms, writes 400 ms, MOD-00:494; the deck 300 ms, [TR] §15.1; otherwise 1,000 ms for 15
--     minutes); the badge SLA at risk at 80% of `badge.sla_hours` (24, 0001); the notification
--     failure rate (over 5% failed in 15 minutes with at least 20 sends, per channel); the webhook
--     signature spike (10 or more invalid signatures per provider in 10 minutes).
--   The thresholds are the coordinator's operational rulings, not owner items.
--
-- Two catalogue jobs (A31): `slo.evaluate` every minute (the burn and the spike) and `ops.checks`
-- every 5 minutes (`security.mfa_gap`, `db.default_partition`). Neither deletes anything, so both
-- may be run on demand. The staleness alert is a worker poll (no row), as P-1086's failed-jobs poll.
-- The notification types need no seed: admin_notifications.type is free text with a CHECK.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set, and the
--     job rows, are kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts
--     (`pnpm db:config-keys`) and packages/db/src/generated/migrations.ts
--     (`pnpm db:migrations-manifest`).
--   * Down: delete the two job rows and the 26 keys.

INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
  ('slo.evaluate', 'every minute',
   'Alert the super admins when the API burns its availability budget (alerts.slo.*) or its 5xx rate spikes (alerts.error_spike.*), once per episode',
   'A31', true, false, true, 'P-1089, TRX-865', '* * * * *'),
  ('ops.checks', 'every 5 minutes',
   'Alert the super admins about an active admin without MFA (v_admin_mfa_gaps) and a row in a DEFAULT partition',
   'A31', true, false, true, 'P-1089, TRX-865', '*/5 * * * *')
ON CONFLICT (name) DO NOTHING;

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  -- Availability SLO and burn (slo.evaluate).
  ('alerts.slo.availability_target_pct', '99.9', 'number',
   'Availability SLO of the API: the share of requests (probe routes and 429 left out) answered without a 5xx (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 90, 99.999, 'percent', 'alerts'),
  ('alerts.slo.min_requests', '50', 'int',
   'Burn floor: neither burn alert fires unless its long window holds at least this many requests (429s out; coordinator ruling, 27 Dec 2026)',
   false, 'TRX-865', 1, 1000000, 'requests', 'alerts'),
  ('alerts.slo.window_days', '30', 'int',
   'Days the availability SLO is measured over; the burn thresholds assume this window (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 90, 'days', 'alerts'),
  ('alerts.slo.fast_burn_rate', '14.4', 'number',
   'Fast burn: slo.burn (priority 1) when the error budget burns faster than this on both fast windows (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 1000, 'times', 'alerts'),
  ('alerts.slo.fast_long_minutes', '60', 'int',
   'Fast burn: the long window (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 5, 1440, 'minutes', 'alerts'),
  ('alerts.slo.fast_short_minutes', '5', 'int',
   'Fast burn: the short window, which also ends the episode (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 240, 'minutes', 'alerts'),
  ('alerts.slo.slow_burn_rate', '6', 'number',
   'Slow burn: slo.burn (priority 2) when the error budget burns faster than this on both slow windows (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 1000, 'times', 'alerts'),
  ('alerts.slo.slow_long_minutes', '360', 'int',
   'Slow burn: the long window (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 5, 1440, 'minutes', 'alerts'),
  ('alerts.slo.slow_short_minutes', '30', 'int',
   'Slow burn: the short window, which also ends the episode (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 240, 'minutes', 'alerts'),
  -- Fleet 5xx spike (slo.evaluate; OPS-06).
  ('alerts.error_spike.window_minutes', '5', 'int',
   'Fleet 5xx spike: the window whose error rate is checked (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 60, 'minutes', 'alerts'),
  ('alerts.error_spike.min_requests', '50', 'int',
   'Fleet 5xx spike: the fewest requests in the window for either test to fire (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 1000000, 'requests', 'alerts'),
  ('alerts.error_spike.rate_pct', '2', 'number',
   'Fleet 5xx spike: api.error_spike when more than this share of the window''s requests got a 5xx (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 0.01, 100, 'percent', 'alerts'),
  ('alerts.error_spike.baseline_multiplier', '3', 'number',
   'Fleet 5xx spike: api.error_spike when the window''s 5xx rate is more than this times the baseline''s (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 100, 'times', 'alerts'),
  ('alerts.error_spike.baseline_minutes', '60', 'int',
   'Fleet 5xx spike: the baseline, the minutes just before the window (the previous hour; coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 5, 1440, 'minutes', 'alerts'),
  -- checkin.escalate staleness (the worker poll).
  ('safety.escalate_stale_minutes', '3', 'int',
   'Minutes without a completed checkin.escalate run before the safety desk and the super admins are alerted (MOD-13-OPS-01; coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 2, 60, 'minutes', 'safety'),
  -- Latency SLO (P-1099).
  ('alerts.latency.read_p95_ms', '200', 'int',
   'Latency SLO, P-1099: the p95 budget of a read (GET) route (MOD-00; coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 10, 60000, 'ms', 'alerts'),
  ('alerts.latency.write_p95_ms', '400', 'int',
   'Latency SLO, P-1099: the p95 budget of a write route (MOD-00; coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 10, 60000, 'ms', 'alerts'),
  ('alerts.latency.deck_p95_ms', '300', 'int',
   'Latency SLO, P-1099: the p95 budget of the deck ([TR] 15.1; coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 10, 60000, 'ms', 'alerts'),
  ('alerts.latency.default_p95_ms', '1000', 'int',
   'Latency SLO, P-1099: the p95 budget of a route no other budget names (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 10, 60000, 'ms', 'alerts'),
  ('alerts.latency.window_minutes', '15', 'int',
   'Latency SLO, P-1099: how long a p95 must stay over its budget before it alerts (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 240, 'minutes', 'alerts'),
  -- Badge SLA at risk (P-1099).
  ('alerts.badge_sla.at_risk_pct', '80', 'int',
   'Badge SLA at risk, P-1099: a pending application past this share of badge.sla_hours alerts the badges.review holders (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 99, 'percent', 'alerts'),
  -- Notification failure rate per channel (P-1099).
  ('alerts.notification_failures.rate_pct', '5', 'number',
   'Notification failures, P-1099: alert when more than this share of a channel''s sends failed in the window (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 0.1, 100, 'percent', 'alerts'),
  ('alerts.notification_failures.window_minutes', '15', 'int',
   'Notification failures, P-1099: the window (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 1440, 'minutes', 'alerts'),
  ('alerts.notification_failures.min_sends', '20', 'int',
   'Notification failures, P-1099: the fewest sends of a channel in the window for it to alert (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 1000000, 'sends', 'alerts'),
  -- Webhook signature spike per provider (P-1099).
  ('alerts.webhook_signatures.min_invalid', '10', 'int',
   'Webhook signatures, P-1099: this many invalid signatures or more from one provider in the window alert (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 100000, 'events', 'alerts'),
  ('alerts.webhook_signatures.window_minutes', '10', 'int',
   'Webhook signatures, P-1099: the window (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-865', 1, 1440, 'minutes', 'alerts')
ON CONFLICT (key) DO NOTHING;

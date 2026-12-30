-- 0351 · P-1292 (TRX-1066; MOD-10 rules 3, 4, 9; GAP-MOD10-124): web (Flutterwave) renewals.
-- Phase: expand; data only. No table change.
--
-- Flutterwave charges a web plan's card every cycle by itself and sends `charge.completed` for each
-- attempt; nothing applied those charges, so a web plan's period never moved. `billing.sync` now
-- verifies each recurring charge by its id, matches it to our row and extends the period once
-- (`apps/worker/src/billing/flutterwave-renewal.ts`). This file adds what that needs in data:
--
-- 1. `billing.renewal_watch`, hourly at :40 (a free slot): the backstop for a renewal whose webhook never came.
--    It reads Flutterwave's charges for each due web plan and writes `renewal-poll:` hand-offs
--    that `billing.sync` applies, or a `renewal-missed:` hand-off that starts grace when
--    Flutterwave has cancelled the subscription with no charge. It never applies anything itself,
--    so it may be run on demand; it deletes nothing.
-- 2. `billing.web_renewal_buffer_hours` (int, 0 to 72, seeded 24; coordinator, 30 Dec 2026): web
--    plan access runs this long past the period end, because Flutterwave's charge and its webhook
--    land after the due date. Access only: the period is unchanged, and a cancel or downgrade ends
--    access at the period end (`billing.period_end`). Server-only, admin-editable.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Safe on a live database and to run a second time (both rows are kept).
--   * The worker already reads `remote_config` and writes `webhook_events`, `transactions`,
--     `subscriptions` and `subscription_events` (`billing.sync`): no `pnpm db:roles` change.
--   * After this file, regenerate packages/db/src/generated/migrations.ts
--     (`pnpm db:migrations-manifest`) and packages/db/src/generated/remote-config-keys.ts
--     (`pnpm db:config-keys`).
--   * Down: DELETE FROM worker_jobs WHERE name = 'billing.renewal_watch';
--     DELETE FROM remote_config WHERE key = 'billing.web_renewal_buffer_hours'.

-- 1 ------------------------------------------------------------------------------------------
INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
 ('billing.renewal_watch', 'hourly at :40',
  'Find web (Flutterwave) renewals whose webhook never came; billing.sync applies them, or starts grace when Flutterwave cancelled the plan',
  'A19', true, false, true, 'TRX-1066; P-1292; GAP-MOD10-124', '40 * * * *')
ON CONFLICT (name) DO NOTHING;

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('billing.web_renewal_buffer_hours', '24', 'int',
   'Hours of access a web plan keeps past its period end while its renewal arrives (not after a cancel or downgrade)',
   false, 'TRX-1066; P-1292; GAP-MOD10-124', 0, 72, 'hours', 'billing')
ON CONFLICT (key) DO NOTHING;

-- 0350 · P-1285 (TRX-1059; MOD-10 rule 7; GAP-MOD10-52, GAP-MOD10-55): the `billing.period_end`
-- catalogue job, which ends a web (Flutterwave) cancel or downgrade at its period end.
-- Phase: expand; data only.
--
-- A web cancel or downgrade stops the plan at Flutterwave at once and keeps it on our row until the
-- period end (`cancel_at_period_end`, with `scheduled_plan_code` for a downgrade). Nothing ended the
-- row afterwards, so it stayed live (`uq_subs_one_live`) and the member could not subscribe again,
-- the downgraded member included (GAP-MOD10-55's "the web app offers the lower plan's checkout").
-- The worker's handler (`apps/worker/src/billing/period-end.ts`) moves each due row to `lapsed`,
-- writes its `lapsed` event, revokes its grants through `revoke_entitlement` and sends N17 once.
--
-- Coordinator rulings (30 Dec 2026): every five minutes, and it may be run on demand (it is
-- idempotent and deletes nothing). The new `transactions.failure_code` value `subscription_ended`
-- (a payment on a subscription we hold that has ended or is ending; billing.sync) needs no change
-- here: `failure_code` is free text.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (the job row is kept).
--   * The worker role already updates `subscriptions`, inserts `subscription_events` and executes
--     `revoke_entitlement` (as `billing.grace` does): no `pnpm db:roles` change.
--   * After this file, regenerate packages/db/src/generated/migrations.ts
--     (`pnpm db:migrations-manifest`).
--   * Down: DELETE FROM worker_jobs WHERE name = 'billing.period_end'.

INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
 ('billing.period_end', 'every 5 minutes',
  'End web (Flutterwave) plans cancelled or switched down once their period ends: lapsed, grants revoked, N17',
  'A19', true, false, true, 'TRX-1059; P-1285; GAP-MOD10-52', '*/5 * * * *')
ON CONFLICT (name) DO NOTHING;

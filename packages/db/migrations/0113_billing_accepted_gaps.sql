-- MOD-10-DB-01 (P-0504; TRX-293; MOD-10 plan §3, §8 task 1; GAP-MOD10-14..18).
--
-- Only what a ruling accepts (coordinator, 14 Dec 2026); prices, product ids, rate-limit policies
-- (TRX-101) and copy are the owner's and are not seeded here.
--
-- 1. `plan_compare_rows` (TRX-103, GAP-MOD10-02): one row per entitlement of the §9 matrix, in the
--    baseline's order. Each names its entitlement, so the numbers come from `role_entitlements` and
--    never drift. `calls.audio_video` (later release, no feature flag) is seeded inactive. The
--    `compare.*` label keys are copy the owner supplies (GAP-MOD10-15).
-- 2. `invoice_counter` (TRX-080, GAP-MOD10-16): one row, locked in the invoice transaction, so a
--    rolled-back transaction burns no number. No yearly reset until the accountant sets the format.
--    The app roles may read and update the row, never add or remove one.
-- 3. `invoices.render` (TRX-058, GAP-MOD10-05) joins the job catalogue, polling every 5 minutes.
-- 4. `worker_jobs.cron` for MOD-10's jobs (ruling R20; GAP-MOD10-17), each only where no cron is set.
--    `billing.sync` runs on webhooks and the `offers.*` jobs stay off with offers (no cron).
-- 5. `billing_credits.part` and a unique index (GAP-MOD10-14): an overturn's credit is booked once
--    per restriction and reason; a credit above the 366-day CHECK is split into parts (400 days are
--    366 + 34), each part once.
-- 6. The store links of GAP-MOD10-08 (TRX-052): public vendor pages (Apple Support, Google Play
--    Help), seeded as public keys the owner may edit (GAP-MOD10-18).
-- 7. The billing rate-limit policies (GAP-MOD10-09, TRX-101): owner decision 14 Dec 2026 (relayed by
--    api-coordinator). Per member, admin-editable like every policy.
--
-- Run notes
--   * Additive and data only, except the new column (with a default) and table; safe on a live
--     database. Re-running changes nothing.
--   * Down: drop `invoice_counter`, the index and `billing_credits.part`; delete the compare rows,
--     the three keys, the four policies and the `invoices.render` row; set the crons below back to
--     NULL.

-- 1. Compare rows ---------------------------------------------------------------------------------
INSERT INTO plan_compare_rows (key, label_key, entitlement_key, sort, is_active)
SELECT replace(e.key, '.', '_'), 'compare.' || replace(e.key, '.', '_'), e.key, r.sort,
       e.key <> 'calls.audio_video'
  FROM (VALUES
    ('discovery.specs_per_day', 1), ('discovery.international', 2),
    ('discovery.international_countries', 3), ('discovery.rewind', 4),
    ('react.like_somewhat', 5), ('likes.see_who', 6), ('likes.sort_filter', 7),
    ('intro.one_minute', 8), ('chat.full', 9), ('chat.open_conversations', 10),
    ('chat.skip_intro', 11), ('chat.message_effects', 12), ('chat.read_receipts', 13),
    ('direct_specs.per_week', 14), ('presence.invisible', 15), ('spotlight.turns_per_week', 16),
    ('spotlight.priority', 17), ('calls.audio_video', 18), ('groups.post', 19),
    ('groups.own_max', 20), ('profile.premium_sections', 21), ('media.photos_max', 22),
    ('media.clips_max', 23), ('verification.carrier_check', 24),
    ('safety.cross_border_briefing', 25)
  ) AS r(key, sort)
  JOIN entitlements e ON e.key = r.key
ON CONFLICT (key) DO NOTHING;

-- 2. Invoice counter ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS invoice_counter (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  next_number bigint  NOT NULL DEFAULT 1 CHECK (next_number >= 1)
);
COMMENT ON TABLE invoice_counter IS 'TRX-080 (GAP-MOD10-05, -16): the one row that issues invoice numbers. Lock it (SELECT … FOR UPDATE) in the invoice transaction and increment it there, so no number is skipped. No yearly reset until the accountant sets the format. PII: none.';
INSERT INTO invoice_counter (id, next_number) VALUES (true, 1) ON CONFLICT (id) DO NOTHING;
-- roles.sql repeats this after its blanket grant; on a fresh cluster the app roles come later.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    REVOKE INSERT, DELETE, TRUNCATE ON invoice_counter FROM app_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    REVOKE INSERT, DELETE, TRUNCATE ON invoice_counter FROM app_admin_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    REVOKE INSERT, DELETE, TRUNCATE ON invoice_counter FROM app_worker;
  END IF;
END $$;

-- 3. The invoice job ------------------------------------------------------------------------------
INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive,
                         source_ref, cron)
VALUES ('invoices.render', 'every 5 min (polls invoices without a PDF)',
        'Render the invoice PDF to storage', 'A19', true, false, 'TRX-058, GAP-MOD10-05',
        '*/5 * * * *')
ON CONFLICT (name) DO NOTHING;

-- 4. MOD-10's schedules (UTC) --------------------------------------------------------------------
UPDATE worker_jobs SET cron = '5 * * * *'  WHERE name = 'billing.grace' AND cron IS NULL;
UPDATE worker_jobs SET cron = '10 * * * *' WHERE name = 'billing.trial_reminder' AND cron IS NULL;
UPDATE worker_jobs SET cron = '20 * * * *' WHERE name = 'entitlements.reconcile' AND cron IS NULL;
UPDATE worker_jobs SET cron = '* * * * *'  WHERE name = 'webhooks.retry' AND cron IS NULL;
UPDATE worker_jobs SET cron = '15 2 * * *' WHERE name = 'billing.reconcile' AND cron IS NULL;
UPDATE worker_jobs SET cron = '50 3 * * *' WHERE name = 'lapse.purge' AND cron IS NULL;
UPDATE worker_jobs SET cron = '0 9 * * *'  WHERE name = 'briefing.refresh' AND cron IS NULL;

-- 5. Credits booked once ------------------------------------------------------------------------
ALTER TABLE billing_credits
  ADD COLUMN IF NOT EXISTS part smallint NOT NULL DEFAULT 1 CHECK (part BETWEEN 1 AND 100);
COMMENT ON COLUMN billing_credits.part IS 'GAP-MOD10-14: the part of a credit above 366 days (366 + the rest), each part booked once per restriction and reason.';
CREATE UNIQUE INDEX IF NOT EXISTS uq_credits_restriction_part
  ON billing_credits (restriction_id, reason, part) WHERE restriction_id IS NOT NULL;

-- 6. Store links (public vendor pages) ------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key)
VALUES
  ('billing.store_manage_url.app_store', '"https://apps.apple.com/account/subscriptions"', 'string',
   'Where an App Store subscriber manages or cancels their subscription (Apple Support: view, change or cancel subscriptions)',
   true, 'GAP-MOD10-08, GAP-MOD10-18', 'billing'),
  ('billing.store_manage_url.google_play', '"https://play.google.com/store/account/subscriptions"', 'string',
   'Where a Google Play subscriber manages or cancels their subscription (Google Play Help: cancel, pause or change a subscription)',
   true, 'GAP-MOD10-08, GAP-MOD10-18', 'billing'),
  ('billing.apple_refund_url', '"https://reportaproblem.apple.com"', 'string',
   'Where an App Store subscriber asks Apple for a refund (Apple Support: request a refund)',
   true, 'GAP-MOD10-08, GAP-MOD10-18', 'billing')
ON CONFLICT (key) DO NOTHING;

-- 7. Billing rate limits (owner, 14 Dec 2026) ----------------------------------------------------
INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('billing.checkout', 'account', 10, 3600, NULL,
   'POST /v1/billing/flutterwave/* (checkout, subscription, change, cancel, payment method)',
   '10 Flutterwave checkout and subscription changes an hour per member'),
  ('billing.restore', 'account', 5, 3600, NULL,
   'POST /v1/billing/restore',
   '5 store restores an hour per member'),
  ('billing.trial', 'account', 5, 86400, NULL,
   'POST /v1/billing/trial/start, POST /v1/billing/trial/cancel',
   '5 trial starts or cancels a day per member'),
  ('billing.reads', 'account', 60, 60, NULL,
   'GET /v1/me/billing, /v1/me/billing/history, /v1/me/invoices/{id}/pdf, /v1/billing/proration-preview',
   '60 billing reads a minute per member')
ON CONFLICT (key) DO NOTHING;

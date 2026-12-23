-- 0254 · MOD-10 A19 subscription actions (P-0875; TRX-077, TRX-650; GAP-MOD10-03; coordinator
-- rulings of 23 Dec 2026). Phase: expand.
--
-- 1. `billing.subscriptions`: an admin's cancel, resume, pause, unpause and plan change of a web
--    (Flutterwave) subscription (ruling Q1). Sensitive, a reason and a fresh step-up on every use,
--    no second approval, as `billing.refund`. Granted to `finance` and `super_admin` (MOD-17 rule
--    25: `super_admin` holds every permission).
-- 2. `subscriptions.paused_reason` gains `admin`: an admin's pause, apart from MOD-05's
--    `suspension`, so neither lifts the other's (ruling Q3).
-- 3. `subscriptions.cancel_reasons` and `cancel_reason` gain `admin_request`: the reason an admin's
--    cancel records (ruling Q4). The single `cancel_reason` keeps the same list as the array.
--
-- Run notes
--   * Data, and three CHECKs widened (no row can fail a wider list). Safe on a live database;
--     re-running changes nothing.
--   * Down: delete the role grants of 'billing.subscriptions' and the permission; put the three
--     CHECKs back to their 0001 lists once no row holds the new values.

INSERT INTO admin_permissions
  (key, domain, description, is_sensitive, requires_reason, requires_approval, requires_reauth)
VALUES
  ('billing.subscriptions', 'billing',
   'Cancel, resume, pause, unpause and change members'' web subscriptions', true, true, false,
   true)
ON CONFLICT (key) DO NOTHING;

INSERT INTO admin_role_permissions (role_id, permission_key)
SELECT id, 'billing.subscriptions' FROM admin_roles WHERE key IN ('finance', 'super_admin')
ON CONFLICT DO NOTHING;

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_paused_reason_check;
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS ck_subscriptions_paused_reason;
ALTER TABLE subscriptions ADD CONSTRAINT ck_subscriptions_paused_reason
  CHECK (paused_reason IN ('suspension', 'store_pause', 'admin'));

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_cancel_reason_check;
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS ck_subscriptions_cancel_reason;
ALTER TABLE subscriptions ADD CONSTRAINT ck_subscriptions_cancel_reason
  CHECK (cancel_reason IN ('cost', 'met', 'few', 'break', 'unsafe', 'other', 'billing_error',
                           'deletion', 'admin_request'));

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_cancel_reasons_check;
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS ck_subscriptions_cancel_reasons;
ALTER TABLE subscriptions ADD CONSTRAINT ck_subscriptions_cancel_reasons
  CHECK (cancel_reasons <@ ARRAY['cost', 'met', 'few', 'break', 'unsafe', 'other', 'billing_error',
                                 'deletion', 'admin_request']::text[]);

COMMENT ON CONSTRAINT ck_subscriptions_paused_reason ON subscriptions IS
  'suspension: MOD-05''s pause; store_pause: a store''s; admin: an A19 admin''s (P-0875, TRX-650). Neither suspension nor admin lifts the other.';
COMMENT ON CONSTRAINT ck_subscriptions_cancel_reasons ON subscriptions IS
  'The member''s cancel reasons, and admin_request for an A19 admin''s cancel (P-0875, TRX-650).';

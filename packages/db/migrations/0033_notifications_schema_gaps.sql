-- 0033 · MOD-11-DB-01b (TRX-081; GAP-MOD11-01, -02, -08, -63, -64; coordinator 10 Dec 2026):
-- the decided MOD-11 schema gaps.
--
-- 1. `notification_templates.throttle` (GAP-MOD11-01): the throttle in a form the worker can read.
--    `throttle_rule` stays as the label the console shows. Kinds and their fields:
--      instant                     no limit
--      batch    window_seconds     at most one send per window, the rest folded in
--      collapse by                 one pending send per `by` (a chat, a ticket); newer replaces older
--      daily    [local_time]       at most one a local day; at `local_time` when given, else the
--                                  first eligible send of the member's local day
--      once     [by] [window_seconds]  once (per `by` when given: an event, a turn, an address;
--                                  within `window_seconds` when given, else ever)
--      schedule days               on the given days after the trigger (day 0 is the trigger)
--    Each seeded template gets the kind its text names (mapping ruled by the coordinator). W08's
--    reminder delay has no source: it is `once` until it is given (GAP-MOD11-63, PLACEHOLDER).
-- 2. `admin_test_destinations` (GAP-MOD11-02): an admin's own push token or phone for test sends.
--    The address is sealed by the field cipher; e-mail test sends use `admin_users.email`. Staff
--    data: the member API login has no access (roles.sql).
-- 3. `newsletter.confirm_resend_hours` = 24 ([WEB W36]; GAP-MOD11-08). The retry keys of that gap
--    stay with the owner (TRX-101) and are not seeded.
-- 4. `newsletter.purge` runs at 03:30 every night, after the 02:00 dump and the 03:00 partition
--    job. Provisional: no source gives a time (GAP-MOD11-64, PLACEHOLDER).
--
-- Run notes
--   * Run `pnpm db:roles` afterwards: the grants follow the schema.
--   * Not safe to run a second time (ADD COLUMN, CREATE TABLE); the runner records it once.

ALTER TABLE notification_templates
  ADD COLUMN throttle jsonb NOT NULL DEFAULT '{"kind":"instant"}'::jsonb
  CONSTRAINT ck_notification_templates_throttle CHECK (
    jsonb_typeof(throttle) = 'object'
    -- coalesce: a missing or null kind must fail the check, not pass it as unknown.
    AND coalesce(throttle->>'kind', '') IN ('instant', 'batch', 'collapse', 'daily', 'once', 'schedule')
  );
COMMENT ON COLUMN notification_templates.throttle IS 'MOD-11 GAP-MOD11-01 TRX-081: machine-readable throttle. kind instant | batch (window_seconds) | collapse (by) | daily ([local_time]) | once ([by], [window_seconds]) | schedule (days). throttle_rule stays as its label.';

UPDATE notification_templates t SET throttle = v.throttle::jsonb
  FROM (VALUES
    ('N01', '{"kind":"batch","window_seconds":3600}'),
    ('N02', '{"kind":"batch","window_seconds":3600}'),
    ('N06', '{"kind":"collapse","by":"chat"}'),
    ('N08', '{"kind":"once","by":"event"}'),
    ('N09', '{"kind":"once","by":"turn"}'),
    ('N10', '{"kind":"daily","local_time":"18:00"}'),
    ('N11', '{"kind":"once"}'),
    ('N12', '{"kind":"once"}'),
    ('N13', '{"kind":"schedule","days":[0,1]}'),
    ('N15', '{"kind":"schedule","days":[1,4,6]}'),
    ('N16', '{"kind":"once"}'),
    ('N17', '{"kind":"once"}'),
    ('N20', '{"kind":"schedule","days":[0,7]}'),
    ('N21', '{"kind":"once"}'),
    ('N22', '{"kind":"once","by":"report_class"}'),
    ('N26', '{"kind":"once","by":"period"}'),
    ('N29', '{"kind":"once"}'),
    ('N30', '{"kind":"collapse","by":"ticket"}'),
    ('N34', '{"kind":"daily"}'),
    ('N35', '{"kind":"once"}'),
    ('N36', '{"kind":"once"}'),
    ('W01', '{"kind":"once","by":"address","window_seconds":86400}'),
    ('W02', '{"kind":"once","by":"entry"}'),
    ('W03', '{"kind":"once","by":"address","window_seconds":86400}'),
    ('W08', '{"kind":"once"}')
  ) AS v(code, throttle)
 WHERE t.code = v.code;

CREATE TABLE admin_test_destinations (
  admin_id        uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  channel         notif_channel_t NOT NULL CHECK (channel IN ('push', 'sms')),
  destination_enc bytea NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (admin_id, channel)
);
COMMENT ON TABLE admin_test_destinations IS 'MOD-11 GAP-MOD11-02 TRX-081: an admin''s own push token or phone number for A25 test sends, sealed by the field cipher; e-mail uses admin_users.email. Staff data, no member access. Goes with the admin.';

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit) VALUES
  ('newsletter.confirm_resend_hours', '24', 'int', 'Hours before a newsletter confirmation e-mail may be sent again to the same address', false, 'WEB W36', 1, NULL, 'hours')
ON CONFLICT (key) DO NOTHING;

UPDATE worker_jobs SET cron = '30 3 * * *' WHERE name = 'newsletter.purge' AND cron IS NULL;

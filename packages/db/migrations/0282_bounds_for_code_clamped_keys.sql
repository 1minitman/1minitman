-- 0282 · MOD-00 follow-up (P-1000; TRX-776; P-0999 class A): the bounds that only the code held.
-- Phase: expand; data only.
--
-- P-0999 found keys whose readers clamp the value to a range while the key rows carry no
-- min_value or max_value, so the console let an admin save a value the code then silently replaced
-- with the seed. Each key now carries the bounds its reader already enforces (coordinator, 25 Dec
-- 2026), so the console and the API refuse such a value instead:
--   * evidence.viewer_idle_minutes   1..120   (safety-reports domain/reports.ts)
--   * gold.new_account_abroad_ds_7d  0..1000  (safety-risk domain/risk.ts)
--   * block.undo_seconds             0..3600  (safety-blocks domain/blocks.ts; migration 0099)
--   * block.rematch_hours            0..8760  (the same)
--   * webhooks.retry_max_attempts    1..10    (worker webhooks-retry.ts)
--   * webhooks.retry_backoff_seconds 10..3600 (the same)
--   * billing.grace_days             1..30    (worker billing/grace.ts)
--   * spotlight.rotations_per_week   0..3     (packages/db spotlight.ts; the turn_no CHECK)
--
-- A key whose live value is outside its new bounds keeps its row unchanged and is named in a
-- NOTICE, so the deploy log shows it and an admin can correct the value first.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: set min_value and max_value back to NULL on these keys.

DO $$
DECLARE
  b record;
  live jsonb;
BEGIN
  FOR b IN
    SELECT * FROM (VALUES
      ('evidence.viewer_idle_minutes', 1, 120),
      ('gold.new_account_abroad_ds_7d', 0, 1000),
      ('block.undo_seconds', 0, 3600),
      ('block.rematch_hours', 0, 8760),
      ('webhooks.retry_max_attempts', 1, 10),
      ('webhooks.retry_backoff_seconds', 10, 3600),
      ('billing.grace_days', 1, 30),
      ('spotlight.rotations_per_week', 0, 3)
    ) AS t(key, lo, hi)
  LOOP
    SELECT value INTO live FROM remote_config WHERE key = b.key;
    IF NOT FOUND THEN
      RAISE NOTICE '0282: % is not seeded here; bounds not set', b.key;
    ELSIF live IS NOT NULL AND live <> 'null'::jsonb
          AND (jsonb_typeof(live) <> 'number' OR live::numeric < b.lo OR live::numeric > b.hi) THEN
      RAISE NOTICE '0282: % holds % outside %..%; bounds not set, correct the value first',
        b.key, live, b.lo, b.hi;
    ELSE
      UPDATE remote_config SET min_value = b.lo, max_value = b.hi WHERE key = b.key;
    END IF;
  END LOOP;
END $$;

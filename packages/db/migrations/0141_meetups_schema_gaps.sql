-- MOD-13-DB-01 (P-0541; TRX-326; MOD-13 plan §3, §8.1 row 1; ruling R20).
--
-- Only what a ruling accepts (coordinator, 15 Dec 2026). The plan names GAP-MOD13-02, -05, -06,
-- -07 and -10 for this task; checked against 0001 and the migrations since:
--   * GAP-MOD13-02 (check-in window, snooze keys) was applied by 0007 (SC-03, TRX-045): nothing here.
--   * GAP-MOD13-05 and -06 (the four trusted-contact texts and the six meet-up notices): TRX-059
--     gives template codes and their seeds to MOD-11 alone, after the wording is approved; their
--     job rules (`notifications.deliver` drains `trusted_contact_messages`; `meetup.reminders`
--     completes a meet-up and writes the EV6 prompt) are TRX-058's, with no DDL: nothing here.
--   * GAP-MOD13-10 (the escalation sound): kept per browser, off by default (the plan's
--     recommendation, accepted); no column: nothing here.
-- What this migration does:
-- 1. GAP-MOD13-07: three rate-limit policies, the plan's values. `share.read` per IP against token
--    guessing on the LG5 link; `trusted_contacts.add` per member against opt-in texts to third
--    parties; `safety.help` per member, where over the limit the request is still accepted and
--    merged into the open escalation (the API's rule, MOD-13-API-04).
-- 2. `worker_jobs.cron` for MOD-13's jobs (ruling R20), from the baseline schedules, each only
--    where no cron is set, each at a minute no other job uses (0018's test keeps `:25` and
--    `03:45` to the auth jobs). UTC, as every cron in the catalogue. `safety.location.purge` is
--    destructive (baseline `is_destructive`), so it is never offered as "run now".
--
-- Run notes
--   * Data only; safe on a live database. Re-running changes nothing.
--   * Down: delete the three policies; set the five crons back to NULL.

-- 1. Rate-limit policies (GAP-MOD13-07) --------------------------------------------------------
INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('share.read', 'ip', 30, 3600, NULL,
   'GET /public/v1/share/*',
   'Trusted-contact link reads per IP per hour'),
  ('trusted_contacts.add', 'account', 5, 86400, NULL,
   'POST /v1/me/trusted-contacts',
   'Opt-in messages per member per day'),
  ('safety.help', 'account', 5, 3600, NULL,
   'POST /v1/safety/help',
   'Help requests per hour; over the limit the request is still accepted and merged into the open escalation')
ON CONFLICT (key) DO NOTHING;

-- 2. MOD-13's schedules (UTC; baseline: every 15 min, every minute, hourly, daily) -------------
UPDATE worker_jobs SET cron = '*/15 * * * *' WHERE name = 'meetup.reminders' AND cron IS NULL;
UPDATE worker_jobs SET cron = '* * * * *'    WHERE name = 'checkin.due' AND cron IS NULL;
UPDATE worker_jobs SET cron = '* * * * *'    WHERE name = 'checkin.escalate' AND cron IS NULL;
UPDATE worker_jobs SET cron = '35 * * * *'   WHERE name = 'share_links.expire' AND cron IS NULL;
UPDATE worker_jobs SET cron = '40 3 * * *'   WHERE name = 'safety.location.purge' AND cron IS NULL;

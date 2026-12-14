-- 0126 · MOD-10-WRK-01 (P-0521; TRX-309; MOD-10 plan §4.2 `webhooks.retry`; GAP-MOD10-69).
--
-- `webhooks.retry` re-queues a billing webhook event whose processing failed for a reason that can
-- pass (a provider query error, a timeout, a database error), with exponential backoff, up to a
-- number of attempts; after the last it raises the `job.failed` console notification once. A
-- refusal that can never pass is marked `permanent` in the row's attempt log by `billing.sync`
-- (#499) and is never retried. Both numbers are settings, not literals:
--
-- 1. `webhooks.retry_max_attempts` 5: the plan's "alert after 5 attempts" (§4.2, [TR §11]).
-- 2. `webhooks.retry_backoff_seconds` 60: the first wait; each later one doubles (60, 120, 240,
--    480 s). An engineering default (coordinator, 14 Dec 2026).
--
-- Neither is public. The job checks the bounds (attempts 1 to 10, the `max_attempts` bound of the
-- baseline's job tables; backoff 10 to 3600 seconds) and fails rather than guess.
--
-- Run notes
--   * Data only; safe on a live database. Re-running changes nothing (ON CONFLICT DO NOTHING).
--   * Down: delete the two keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key)
VALUES
  ('webhooks.retry_max_attempts', '5', 'int',
   'Processing attempts for a billing webhook event before webhooks.retry stops and alerts (1 to 10)',
   false, 'MOD-10 plan §4.2, TR §11; TRX-309', 'billing'),
  ('webhooks.retry_backoff_seconds', '60', 'int',
   'First wait before webhooks.retry re-queues a failed billing webhook event; each later wait doubles (10 to 3600)',
   false, 'TRX-309 (engineering default)', 'billing')
ON CONFLICT (key) DO NOTHING;

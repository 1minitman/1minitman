-- 0063 · MOD-06-WRK-01 (P-0418; TRX-230; GAP-MOD06-02, GAP-MOD06-26, coordinator 12 Dec 2026): the
-- Black Badge auto-decision rules and the sweep that applies them.
--
-- `badge.autodecide_rules` holds the owner's rules (TRX-101: nothing is seeded with a guess), so it
-- starts not set: while it is null every application goes to a human reviewer, and the job decides
-- nothing. Its shape (GAP-MOD06-26) is
--   { "require_liveness_pass": bool|null, "max_duplicate_face_confidence": 0..1|null,
--     "min_device_integrity": "meets_strong"|"meets_device"|"meets_basic"|null }
-- with null meaning that rule is off. Not public: only the worker and the console read it.
--
-- `badge.autodecide` becomes a sweep (coordinator): every minute it looks at submitted applications
-- whose review case is still queued and unclaimed, instead of the API enqueueing it on submit.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('badge.autodecide_rules', 'null', 'json',
   'Auto-decision rules. Not set: every application goes to a human', false,
   'MOD-06 GAP-MOD06-02, GAP-MOD06-26, TRX-230', 'verification')
ON CONFLICT (key) DO NOTHING;

UPDATE worker_jobs SET cron = '* * * * *', schedule = 'every minute'
 WHERE name = 'badge.autodecide' AND cron IS NULL;

-- 0320 · MOD-00 follow-up (P-1086; TRX-862; P-1082 survey #2, #4, #12, #13): failures that
-- complete silently now alert. Phase: expand; data only.
--
-- Coordinator rulings (26 Dec 2026):
--   #2  A missed check-in that cannot be escalated alerts once per check-in (`job.failed` deduped
--       by the check-in id, and a `safety.checkin_not_escalated` notice to the safety desk), and
--       is still tried on every run until it escalates or closes. No row here: the code only.
--   #4  A new job, `safety.escalations_unacked`, every minute: an escalation unacknowledged after
--       `safety.ack_alert_minutes` (5; TR §14, ADR-0036, MOD-13-OPS-01) notifies every holder of
--       `safety.escalations` once (`safety.escalation_unacknowledged`, priority 1). Not
--       `safety.ack_target_minutes` (15), the desk's overdue target, a different number.
--   #12 Six jobs that retried a failing item silently raise `job.failed` once per stuck item
--       (reason `item_stuck`): erasure.run after `erasure.alert_after_attempts` (3) attempts;
--       face_template.delete, liveness.purge and badge.refund once an item has been due for
--       `jobs.stuck_item_hours` (24), and at once for a reference that will not open or an
--       `unknown_transaction`; billing.reconcile for each failed provider-day run;
--       reports.urgent_notify for an urgent report no admin covers after
--       `reports.unbelled_alert_minutes` (15). Items keep being retried; only the alert is new.
--   #13 A worker poll (no catalogue row) reads `pgboss.job` read-only through the queue login and
--       raises `job.failed` for a job that failed without runAttempt (a timeout, a crash).
--   The four defaults are the coordinator's operational rulings, not owner items.
--
-- The notification types need no seed: admin_notifications.type is free text with a CHECK.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set, and the
--     job row, are kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the job row and the four keys.

INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
  ('safety.escalations_unacked', 'every minute',
   'Alert the safety desk once about each escalation still unacknowledged after safety.ack_alert_minutes',
   'A15', true, false, true, 'P-1086, TRX-862', '* * * * *')
ON CONFLICT (name) DO NOTHING;

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('safety.ack_alert_minutes', '5', 'int',
   'Minutes an escalation may wait for its acknowledgement before the safety desk is alerted once (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-862', 1, 60, 'minutes', 'safety'),
  ('erasure.alert_after_attempts', '3', 'int',
   'Failed attempts after which an account deletion alerts the jobs page once; it is still tried every run (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-862', 1, 50, 'attempts', 'privacy'),
  ('jobs.stuck_item_hours', '24', 'int',
   'Hours an item may stay due in face_template.delete, liveness.purge or badge.refund before the jobs page is alerted once (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-862', 1, 720, 'hours', 'platform'),
  ('reports.unbelled_alert_minutes', '15', 'int',
   'Minutes an urgent report may wait with no admin to notify before the jobs page is alerted once (coordinator ruling, 26 Dec 2026)',
   false, 'TRX-862', 1, 1440, 'minutes', 'safety')
ON CONFLICT (key) DO NOTHING;

-- 0290 · MOD-00 follow-up (P-1008; TRX-784; P-0999 group C, part c): the worker's tunable values
-- and four contract PLACEHOLDERs become admin-managed keys. Phase: expand; data only.
--
-- Each key is seeded at the value the code uses today, so nothing changes until an admin edits it,
-- and carries the bounds its reader holds it to (coordinator, 25 Dec 2026). A job reads its keys
-- when each run starts; a value missing, not whole or out of bounds reads as the coded value.
--
--   Worker: notifications.broadcast_fan_out_batch 1000 (100..5000, GAP-MOD11-51);
--   trusted_contacts.send_max_attempts 5 (1..10), retry_backoff_base_seconds 60 (10..600),
--   retry_backoff_max_seconds 3600 (60..86400); billing.disputes_lookback_days 180 (30..365),
--   billing.dispute_due_alert_hours 24 (1..168), billing.refund_give_up_days 45 (7..180,
--   GAP-MOD10-62); media.upload.abandon_margin_hours 24 (1..168); cms.publish_max_paths 50
--   (1..500); cms.media.retry_first_minutes 5 and retry_second_minutes 20 (1..1440 each; two
--   ints, as 0255 allows two retries).
--   Contract PLACEHOLDERs, the contract's value the ceiling and the server enforcing the key:
--   reports.screenshots_max 5 (0..5, public: the member app needs it; GAP-MOD09-08, GAP-MOD09-20);
--   notifications.broadcast_estimate_max_age_minutes 15 (1..60, GAP-MOD11-33);
--   admin.search_query_min_chars 2 (2..20) and admin.search_query_max_chars 100 (20..100),
--   GAP-MOD00-82, private (the console reads them through the admin config route);
--   privacy.evidence_max 10 (1..10).
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('notifications.broadcast_fan_out_batch', '1000', 'int',
   'Members a broadcast is written to in one transaction while it fans out',
   false, 'TRX-784', 100, 5000, 'members', 'notifications'),
  ('trusted_contacts.send_max_attempts', '5', 'int',
   'Tries before a message to a trusted contact is marked failed',
   false, 'TRX-784', 1, 10, 'attempts', 'safety'),
  ('trusted_contacts.retry_backoff_base_seconds', '60', 'int',
   'Wait before the first retry of a message to a trusted contact; each next wait doubles',
   false, 'TRX-784', 10, 600, 'seconds', 'safety'),
  ('trusted_contacts.retry_backoff_max_seconds', '3600', 'int',
   'Longest wait between retries of a message to a trusted contact',
   false, 'TRX-784', 60, 86400, 'seconds', 'safety'),
  ('billing.disputes_lookback_days', '180', 'int',
   'How far back each disputes sync lists chargebacks',
   false, 'TRX-784', 30, 365, 'days', 'billing'),
  ('billing.dispute_due_alert_hours', '24', 'int',
   'An open dispute this close to its due date alerts the admins who decide disputes',
   false, 'TRX-784', 1, 168, 'hours', 'billing'),
  ('billing.refund_give_up_days', '45', 'int',
   'A web refund the provider has not answered after this many days is marked failed',
   false, 'TRX-784', 7, 180, 'days', 'billing'),
  ('media.upload.abandon_margin_hours', '24', 'int',
   'Hours after an upload link expires before an upload never completed is removed',
   false, 'TRX-784', 1, 168, 'hours', 'presence'),
  ('cms.publish_max_paths', '50', 'int',
   'Pages a site publish purges one by one; past this it purges the whole site',
   false, 'TRX-784', 1, 500, 'paths', 'cms'),
  ('cms.media.retry_first_minutes', '5', 'int',
   'Wait after a library file first fails to process',
   false, 'TRX-784', 1, 1440, 'minutes', 'cms'),
  ('cms.media.retry_second_minutes', '20', 'int',
   'Wait after a library file fails to process a second time',
   false, 'TRX-784', 1, 1440, 'minutes', 'cms'),
  ('reports.screenshots_max', '5', 'int',
   'Screenshots a member may attach to one report (at most 5)',
   true, 'TRX-784', 0, 5, 'screenshots', 'safety'),
  ('notifications.broadcast_estimate_max_age_minutes', '15', 'int',
   'A broadcast''s audience estimate older than this must be run again before scheduling',
   false, 'TRX-784', 1, 60, 'minutes', 'notifications'),
  ('admin.search_query_min_chars', '2', 'int',
   'Fewest characters the console''s global search accepts',
   false, 'TRX-784', 2, 20, 'characters', 'admin'),
  ('admin.search_query_max_chars', '100', 'int',
   'Most characters the console''s global search accepts',
   false, 'TRX-784', 20, 100, 'characters', 'admin'),
  ('privacy.evidence_max', '10', 'int',
   'Evidence files one privacy request may list (at most 10)',
   false, 'TRX-784', 1, 10, 'files', 'privacy')
ON CONFLICT (key) DO NOTHING;

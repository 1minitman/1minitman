-- 0285 · P-1002 (TRX-778; MOD-08 rule 18; P-0999's survey, TRX-775): the Direct Spec spam score's
-- numbers become one admin-managed JSON key. Phase: expand; data only.
--
-- P-0782 built the score on the signals the coordinator chose, with its own numbers as named
-- constants. They are seeded here at exactly those values, so no score changes until an admin
-- edits them:
--   * `dm_request.spam_weights`: {new_account_hours: 168, hour_burst: 5, day_burst: 12,
--     recent_answer_days: 30, min_answered: 5, weights: {new_account: 0.2, hour_burst: 0.25,
--     day_burst: 0.15, decline_share: 0.35, note_flagged: 0.5}}. Group `chat`, beside
--     `dm_request.filter_min_score`; not public (the score is never shown to members).
-- The shape is checked on every admin write (`dmSpamWeightsProblem`, 422) and on every read: a
-- value that does not fit scores with these defaults and is logged.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the key.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('dm_request.spam_weights',
   '{"new_account_hours": 168, "hour_burst": 5, "day_burst": 12, "recent_answer_days": 30, "min_answered": 5, "weights": {"new_account": 0.2, "hour_burst": 0.25, "day_burst": 0.15, "decline_share": 0.35, "note_flagged": 0.5}}',
   'json',
   'The Direct Spec spam score: account-age hours, hourly and daily burst counts, the decline look-back in days, the fewest answered requests that count, and each signal''s weight (0 to 1)',
   false, 'TRX-778', 'chat')
ON CONFLICT (key) DO NOTHING;

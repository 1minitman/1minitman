-- 0251 · MOD-10 rule 23, the chargeback review case's SLA (P-0870; TRX-645; GAP-MOD10-100), as
-- ruled by api-coordinator on 23 Dec 2026. Phase: expand; data only.
--
-- The owner decided GAP-MOD10-100 on 23 Dec 2026: a lost card dispute opens a chargeback review
-- case (`moderation_cases.kind = 'payment_risk'`, source `disputes`) in the A14 moderation queue,
-- suggesting a `chargeback` restriction that a moderator confirms or dismisses. Nothing is applied
-- by itself. The worker opens the case; this file seeds when it is due.
--
-- 1. `billing.chargeback_case_sla_minutes`: when that case is due. PROPOSED default 1440 (24
--    hours, as `safety.auto_restrict_case_sla_minutes`); no owner decision sets it (GAP-MOD10-102,
--    the same owner question as GAP-MOD09-84). An admin may change it within 15..10080.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007, 0062, 0163, 0204 and 0214.
--   * Safe to run again (ON CONFLICT DO NOTHING).
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts

-- 1.
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('billing.chargeback_case_sla_minutes', '1440', 'int',
   'Moderation: the chargeback review case a lost card dispute opens is due this many minutes after it opens',
   false, 'TRX-645; GAP-MOD10-102 (proposed)', 15, 10080, 'minutes', 'billing')
ON CONFLICT (key) DO NOTHING;

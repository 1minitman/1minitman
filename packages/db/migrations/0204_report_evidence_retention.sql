-- 0204 · MOD-16-WRK-03, the report-evidence part of `retention.purge` (P-0652; TRX-433), as ruled
-- by api-coordinator on 16 Dec 2026. Phase: expand; data only.
--
-- `retention.report_evidence_months`: how many months after it is resolved report and appeal
-- evidence is kept before `retention.purge` deletes it. 1MM-DB-06's retention table gives the two
-- tables one row ("report_evidence, appeal_evidence … 12 months after resolution … deleted unless
-- on legal hold … retention.purge"), so one key holds it (coordinator, 18 Dec 2026): a
-- `report_evidence` row counts from its report's resolution (MOD-16-WRK-03, P-0652), an
-- `appeal_evidence` row from its appeal's decision or withdrawal (P-0655). The `reports` table
-- comment in 0001: "Retention: 12 months after resolution (evidence) unless legal hold". Default 12; bounded 1 to 12: an admin may shorten the retention, never extend it
-- past 12 months, which is a legal decision (GAP-MOD16-47). Not public.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007, 0062 and 0163.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts
--     (`pnpm db:config-keys`).
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('retention.report_evidence_months', '12', 'int',
   'Months after resolution that report and appeal evidence is kept before retention.purge deletes it (DB-06 retention row; legal holds, open cases and open appeals keep it); at most 12',
   false, 'TRX-433; DB-06', 1, 12, 'months', 'privacy')
ON CONFLICT (key) DO NOTHING;

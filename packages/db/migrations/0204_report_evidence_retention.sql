-- 0204 · MOD-16-WRK-03, the report-evidence part of `retention.purge` (P-0652; TRX-433), as ruled
-- by api-coordinator on 16 Dec 2026. Phase: expand; data only.
--
-- `retention.report_evidence_months`: how many months after its report is resolved a
-- `report_evidence` row is kept before `retention.purge` deletes it (1MM-DB-06 retention table:
-- "report_evidence … 12 months after resolution … deleted unless on legal hold … retention.purge";
-- the `reports` table comment in 0001: "Retention: 12 months after resolution (evidence) unless
-- legal hold"). Default 12; bounded 1 to 12: an admin may shorten the retention, never extend it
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
   'Months after its report is resolved that report evidence is kept before retention.purge deletes it (legal holds, open cases and open appeals keep it); at most 12',
   false, 'TRX-433; DB-06', 1, 12, 'months', 'privacy')
ON CONFLICT (key) DO NOTHING;

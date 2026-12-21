-- 0214 · MOD-09-WRK-followup-abuse-auto-restrict (P-0680; TRX-460; GAP-MOD09-30), as ruled by
-- api-coordinator on 20 Dec 2026. Phase: expand.
--
-- MOD-09 rule 30 and rule 8 [TR §13.4: "several money-related reports auto-restrict the account
-- pending review"]. The member API records an `abuse_rule_hits` row with `action_taken`
-- `auto_restrict` in the member's own transaction; that committed row is the request (the API
-- login cannot reach pg-boss). The worker job `abuse.auto_restrict`, every minute, restricts the
-- member (no end: pending review), opens or joins their `abuse_rule_hit` case and stamps the hit.
--
-- 1. `abuse_rule_hits.restriction_handled_at` and `.restriction_id`: when the job took the hit,
--    and the restriction it made or found. A partial index holds only the hits still waiting.
-- 2. Backfill: every `auto_restrict` hit recorded before this file is stamped handled, so a hit
--    from the time the restriction was only logged (GAP-MOD09-30's placeholder) never restricts
--    anyone. Idempotent: it touches only rows not yet stamped.
-- 3. Grants: the worker may UPDATE only `user_id` (erasure's detach, steps.ts) and the two new
--    columns; the member and admin APIs may not UPDATE a hit at all (they only insert and read).
--    Guarded, as CI migrates before the roles exist.
-- 4. The sanction reason `abuse_rule` (category `abuse_rule`, not `minor`: it allows restrict,
--    suspend and ban, P-0695). Its console label is `reason.sanction.abuse_rule`; its member text
--    key `sanction.abuse_rule` has no copy yet (GAP-MOD09-85, owner copy review; blocks production).
-- 5. `safety.auto_restrict_case_sla_minutes`: when the case opened for an automatic restriction
--    is due. PROPOSED default 1440 (24 hours, as a non-urgent report reason's
--    report_reasons.sla_minutes); no owner decision sets this SLA (GAP-MOD09-84, on the owner's
--    list). An admin may change it within 15..10080.
-- 6. The job in the catalogue, every minute.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007, 0062, 0163 and 0204.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts
--     (`pnpm db:config-keys`).
--   * Safe to run a second time.

-- 1.
ALTER TABLE abuse_rule_hits
  ADD COLUMN IF NOT EXISTS restriction_handled_at timestamptz,
  ADD COLUMN IF NOT EXISTS restriction_id uuid REFERENCES account_restrictions(id) ON DELETE SET NULL;

COMMENT ON COLUMN abuse_rule_hits.restriction_handled_at IS
  'P-0680: when abuse.auto_restrict took this auto_restrict hit (restricted, joined a live restriction, or skipped); NULL while it waits. Hits recorded before 0214 are stamped.';
COMMENT ON COLUMN abuse_rule_hits.restriction_id IS
  'P-0680: the restriction abuse.auto_restrict made or found for this hit; NULL when skipped (banned, deleted, erased) or not an auto_restrict hit.';

CREATE INDEX IF NOT EXISTS idx_rule_hits_restrict_pending ON abuse_rule_hits (id)
  WHERE action_taken = 'auto_restrict' AND restriction_handled_at IS NULL AND user_id IS NOT NULL;

-- 2.
UPDATE abuse_rule_hits
   SET restriction_handled_at = created_at
 WHERE action_taken = 'auto_restrict' AND restriction_handled_at IS NULL;

-- 3.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    REVOKE UPDATE ON abuse_rule_hits FROM app_worker;
    GRANT UPDATE (user_id, restriction_handled_at, restriction_id) ON abuse_rule_hits TO app_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    REVOKE UPDATE ON abuse_rule_hits FROM app_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    REVOKE UPDATE ON abuse_rule_hits FROM app_admin_api;
  END IF;
END $$;

-- 4.
INSERT INTO decision_reasons (domain, code, category, label_key, member_message_key, is_permanent, sort) VALUES
  ('sanction', 'abuse_rule', 'abuse_rule', 'reason.sanction.abuse_rule', 'sanction.abuse_rule', false, 13)
ON CONFLICT (domain, code) DO NOTHING;

-- 5.
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('safety.auto_restrict_case_sla_minutes', '1440', 'int',
   'Safety desk: the case opened for an automatic restriction (abuse rule, pending review) is due this many minutes after it opens',
   false, 'TRX-460; GAP-MOD09-84 (proposed)', 15, 10080, 'minutes', 'safety')
ON CONFLICT (key) DO NOTHING;

-- 6.
INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron) VALUES
 ('abuse.auto_restrict', 'every minute',
  'Restrict each member an auto_restrict abuse rule matched, pending review, and open their case',
  'A17', false, false, true, 'MOD-09 rules 8, 30; TRX-460; P-0680', '* * * * *')
ON CONFLICT (name) DO NOTHING;

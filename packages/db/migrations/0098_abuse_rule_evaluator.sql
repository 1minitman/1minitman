-- 0098 · MOD-09-API-02 (P-0482; TRX-275; GAP-MOD09-26 to GAP-MOD09-29; coordinator 13 Dec 2026):
-- what the abuse-rule evaluator needs from `abuse_rules`, where it records failures, and the
-- weights of the trust-signal writer.
--
-- 1. Rule 28 [ADM A17]: an edit bumps `version`. A BEFORE UPDATE trigger sets `version` to the old
--    value plus one when any field the evaluator reads (kind, pattern, applies_to, action,
--    threshold, locales, is_active) or the name changes, and keeps the old value otherwise, so
--    `version` cannot be set by hand. The evaluator caches compiled rules by (id, version).
-- 2. Rule 30 [ADM A17]: `auto_restrict` only on `velocity` and `classifier` rules (CHECK). The three
--    seeded rules are `block_inline`.
-- 3. Rule 31 [ADM A17], GAP-MOD09-26: `abuse_rule_failures`, one row per rule version the evaluator
--    could not run (pattern does not compile, refused by the complexity check, over its time
--    budget, unreadable threshold). Like `abuse_rule_hits` it holds no text, and unlike hits no
--    member: a failure belongs to the rule. Retention 12 months, as for hits.
-- 4. Rule 32 [TR §13.4], GAP-MOD09-27: the contact-detail filter covers names, so the seeded
--    `contact_details` rule gains `first_name`; rule 29: its two unbounded repeats are bounded
--    (`{4,20}`, `{3}`), which matches the same texts (its version goes up by the trigger).
-- 5. Rule 33 [SQL], GAP-MOD09-28: `trust.signal_weights`, server-only, the weight the writer stores
--    per signal. Every value is 1 until the T&S lead sets them (PLACEHOLDER: nothing reads the score
--    yet). `app_api` loses SELECT, UPDATE and DELETE on `trust_signals` in roles.sql.
--
-- Run notes
--   * Run `pnpm db:roles` afterwards, as after every migration.
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Safe to run a second time.

CREATE OR REPLACE FUNCTION abuse_rules_bump_version() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (NEW.kind, NEW.pattern, NEW.applies_to, NEW.action, NEW.threshold, NEW.locales,
      NEW.is_active, NEW.name)
     IS DISTINCT FROM
     (OLD.kind, OLD.pattern, OLD.applies_to, OLD.action, OLD.threshold, OLD.locales,
      OLD.is_active, OLD.name) THEN
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION abuse_rules_bump_version() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_abuse_rules_version ON abuse_rules;
CREATE TRIGGER trg_abuse_rules_version BEFORE UPDATE ON abuse_rules
  FOR EACH ROW EXECUTE FUNCTION abuse_rules_bump_version();

ALTER TABLE abuse_rules DROP CONSTRAINT IF EXISTS ck_abuse_rules_auto_restrict;
ALTER TABLE abuse_rules ADD CONSTRAINT ck_abuse_rules_auto_restrict
  CHECK (action <> 'auto_restrict' OR kind IN ('velocity', 'classifier')) NOT VALID;
ALTER TABLE abuse_rules VALIDATE CONSTRAINT ck_abuse_rules_auto_restrict;

CREATE TABLE IF NOT EXISTS abuse_rule_failures (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rule_id      uuid NOT NULL REFERENCES abuse_rules(id) ON DELETE CASCADE,
  rule_version integer NOT NULL,
  surface      text NOT NULL,
  reason       text NOT NULL CHECK (reason IN ('compile', 'complexity', 'timeout', 'threshold')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rule_failures_rule ON abuse_rule_failures (rule_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rule_failures_brin ON abuse_rule_failures USING brin (created_at);
COMMENT ON TABLE abuse_rule_failures IS 'Rule versions the evaluator could not run (compile, complexity, timeout, threshold); no text and no member is stored. Retention 12 months. PII: none.';

UPDATE abuse_rules
   SET applies_to = applies_to || ARRAY['first_name']
 WHERE key = 'contact_details' AND NOT ('first_name' = ANY (applies_to));

-- Rule 29: the complexity check allows one unbounded repeat per pattern and none beside it, and
-- the seeded pattern has two (`[\d\s-]{4,}`, `[a-z0-9_.]{3,}`). The pattern is not anchored, so
-- `{4,20}` and `{3}` match the same texts: any longer run holds a match of the bounded form. Only
-- the seeded text is replaced; a pattern an admin has edited is left as it is.
UPDATE abuse_rules
   SET pattern = '(\+?\d[\d\s-]{4,20}\d|@[a-z0-9_.]{3}|https?://|www\.|\.(com|ng|net|org)(\W|$)|whatsapp|telegram|instagram|snapchat|wa\.me|t\.me)'
 WHERE key = 'contact_details'
   AND pattern = '(\+?\d[\d\s-]{4,}\d|@[a-z0-9_.]{3,}|https?://|www\.|\.(com|ng|net|org)(\W|$)|whatsapp|telegram|instagram|snapchat|wa\.me|t\.me)';

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('trust.signal_weights',
   '{"no_show": 1, "didnt_feel_right": 1, "money_report": 1, "scam_report": 1, "carrier_clear": 1, "sim_swap": 1, "verified": 1, "long_tenure": 1, "blocked_by_many": 1}',
   'json', 'Weight stored with each trust signal, per signal (internal; never shown to members)', false,
   'SQL trust_signals, TRX-275, GAP-MOD09-28', 'safety')
ON CONFLICT (key) DO NOTHING;

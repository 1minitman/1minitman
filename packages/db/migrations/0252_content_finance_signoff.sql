-- 0252 · MOD-15 rule 17, the finance sign-off of an investor document's figures (P-0855; TRX-629;
-- coordinator ruling Q5 of 23 Dec 2026). Phase: expand.
--
-- `content.finance_signoff`: signing off the figures of an investor document (kinds financials,
-- cap_table, report, deck and dd_pack) before it publishes (`investor_documents.finance_signoff_by`;
-- MOD-15 plan rule 17: "no figure is published without finance_signoff_by"). Flags as
-- `content.review_legal`: a reason on every use, no second approval, no step-up.
--
-- Granted to `super_admin` only (ruling Q5, then (a) of 23 Dec 2026): MOD-17 rule 25 has
-- `super_admin` hold every permission of the catalogue, as 0221 did for `privacy.rectify`. No other
-- role holds it; the owner grants it to the person who signs off finance (A05).
--
-- Run notes
--   * Data only; safe on a live database. Re-running changes nothing.
--   * Down: delete the role grants of 'content.finance_signoff', then the permission.

INSERT INTO admin_permissions
  (key, domain, description, is_sensitive, requires_reason, requires_approval, requires_reauth)
VALUES
  ('content.finance_signoff', 'content', 'Finance sign-off of the figures in investor documents',
   false, true, false, false)
ON CONFLICT (key) DO NOTHING;

INSERT INTO admin_role_permissions (role_id, permission_key)
SELECT id, 'content.finance_signoff' FROM admin_roles WHERE key = 'super_admin'
ON CONFLICT DO NOTHING;

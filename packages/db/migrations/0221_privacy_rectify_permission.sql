-- 0221 · MOD-16 rule 28, birth-date rectification (P-0757; TRX-534; coordinator rulings of
-- 21 Dec 2026). Phase: expand.
--
-- `privacy.rectify`: asking for and approving the change of a member's birth date from a privacy
-- request of kind `rectify` with evidence (1MM-DB-06 §6: "Birth date is locked … and is changed
-- only from a privacy request with evidence and approval"; MOD-16 plan rule 28). Sensitive, with a
-- reason, an approval by a second holder and a fresh step-up (ruling A).
--
-- Granted to `privacy_officer` and `super_admin` only: changing a birth date is too sensitive for
-- the broad roles (ruling A). Other roles get it through A05 if the owner decides.
--
-- Run notes
--   * Data only; safe on a live database. Re-running changes nothing.
--   * Down: delete the two role grants, then the permission.

INSERT INTO admin_permissions
  (key, domain, description, is_sensitive, requires_reason, requires_approval, requires_reauth)
VALUES
  ('privacy.rectify', 'privacy', 'Rectify a member''s birth date from a privacy request', true,
   true, true, true)
ON CONFLICT (key) DO NOTHING;

INSERT INTO admin_role_permissions (role_id, permission_key)
SELECT id, 'privacy.rectify' FROM admin_roles WHERE key IN ('privacy_officer', 'super_admin')
ON CONFLICT DO NOTHING;

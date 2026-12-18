-- 0186 · MOD-10-API-10b (P-0524; TRX-311; [ADM A19] reconciliation "Mark explained").
--
-- `billing.reconcile`: marking a reconciliation difference explained, with a note. It is a write,
-- so it does not ride on `billing.read` (coordinator, 14 Dec 2026). A reason is required; no
-- approval, no re-authentication.
--
-- Granted to `super_admin` only (rule 25): the safe default. Which finance roles hold it is the
-- owner's to decide (owner item "assign billing.reconcile"), through A05.
--
-- Run notes
--   * Data only; safe on a live database. Re-running changes nothing.
--   * Down: delete the role grant, then the permission.

INSERT INTO admin_permissions
  (key, domain, description, is_sensitive, requires_reason, requires_approval, requires_reauth)
VALUES
  ('billing.reconcile', 'billing', 'Mark reconciliation differences explained', false, true,
   false, false)
ON CONFLICT (key) DO NOTHING;

INSERT INTO admin_role_permissions (role_id, permission_key)
SELECT id, 'billing.reconcile' FROM admin_roles WHERE key = 'super_admin'
ON CONFLICT DO NOTHING;

-- 0257 · MOD-10 A23 payouts: the import's permission and row cap (P-0876; TRX-651; TRX-077;
-- closes GAP-MOD10-04), as ruled by api-coordinator on 23 Dec 2026. Phase: expand; data only.
--
-- `POST /admin/v1/billing/payouts/import` (TRX-077) takes a canonical CSV of `payouts` rows for one
-- provider and writes them all or none; `GET /admin/v1/billing/payouts` lists them for A23.
--
-- 1. `billing.payouts.import`: writing finance data, so not on `billing.export` (the read and
--    export side) and not on `billing.read`. Sensitive, a reason required, no approval, no
--    re-authentication. Granted to `super_admin` only (rule 25), as 0186 did for
--    `billing.reconcile`: which finance roles hold it is the owner's to decide, through A05.
-- 2. `billing.payouts_import_max_rows`: the most rows one import takes. 5000 (coordinator,
--    23 Dec 2026); an admin may change it within 1..50000. The body itself is capped by the admin
--    surface's 1 MiB limit.
--
-- Run notes
--   * Data only; safe on a live database. Every statement is safe to run a second time.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007, 0062, 0163, 0204, 0214 and 0251.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts
--   * Down: delete the role grant, the permission and the key.

-- 1.
INSERT INTO admin_permissions
  (key, domain, description, is_sensitive, requires_reason, requires_approval, requires_reauth)
VALUES
  ('billing.payouts.import', 'billing', 'Import provider payouts and fees (A23)', true, true,
   false, false)
ON CONFLICT (key) DO NOTHING;

INSERT INTO admin_role_permissions (role_id, permission_key)
SELECT id, 'billing.payouts.import' FROM admin_roles WHERE key = 'super_admin'
ON CONFLICT DO NOTHING;

-- 2.
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('billing.payouts_import_max_rows', '5000', 'int',
   'A23: the most payout rows one CSV import takes; a larger file is refused whole',
   false, 'TRX-651', 1, 50000, 'rows', 'billing')
ON CONFLICT (key) DO NOTHING;

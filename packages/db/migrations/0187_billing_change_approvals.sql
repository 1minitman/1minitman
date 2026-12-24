-- 0187 · MOD-10-API-10c (P-0528; TRX-311; [ADM A21] prices and the entitlement matrix).
--
-- A21's price and matrix changes run as approval executors (MOD-01's engine: requested, approved
-- by a second admin after re-authentication, then executed once). The engine runs an approval's
-- executor once; these columns make the write itself idempotent on the approval as well, so a
-- retry inside execution writes nothing twice (coordinator, 14 Dec 2026):
--
-- 1. `prices.approval_id`: the approval that wrote a price version; unique, so a second run of the
--    same approval inserts no second version.
-- 2. `entitlement_matrix_version.last_approval_id`: the last approval that changed
--    `role_entitlements`. The table stays closed to every login (0115: only its trigger raises
--    the version), so the matrix executor claims the approval through `claim_matrix_approval()`,
--    a definer that records it and answers false when it is already recorded: the executor then
--    writes nothing. EXECUTE goes to the admin login only.
--
-- Run notes
--   * Additive (two nullable columns, a unique index on a column that is null everywhere); safe on
--     a live database. Re-running changes nothing.
--   * Down: drop the function and the two columns.

ALTER TABLE prices
  ADD COLUMN IF NOT EXISTS approval_id uuid REFERENCES admin_approvals(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_prices_approval ON prices (approval_id)
  WHERE approval_id IS NOT NULL;
COMMENT ON COLUMN prices.approval_id IS
  'The A21 approval that wrote this price version (MOD-10-API-10c, P-0528, TRX-311); unique, so the executor is idempotent on it. NULL for seeded and migrated versions.';

ALTER TABLE entitlement_matrix_version
  ADD COLUMN IF NOT EXISTS last_approval_id uuid REFERENCES admin_approvals(id) ON DELETE SET NULL;
COMMENT ON COLUMN entitlement_matrix_version.last_approval_id IS
  'The last A21 approval that changed role_entitlements (MOD-10-API-10c, P-0528, TRX-311); the matrix executor writes nothing when it is its own.';

CREATE OR REPLACE FUNCTION claim_matrix_approval(p_approval uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_approval IS NULL THEN
    RAISE EXCEPTION 'a matrix change names its approval' USING ERRCODE = '22004';
  END IF;
  UPDATE public.entitlement_matrix_version
     SET last_approval_id = p_approval
   WHERE id AND last_approval_id IS DISTINCT FROM p_approval;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION claim_matrix_approval(uuid) FROM PUBLIC;
COMMENT ON FUNCTION claim_matrix_approval(uuid) IS
  'A21 matrix executor (P-0528, TRX-311): records the approval as the last to change role_entitlements; false when it already is, so a retried execution writes nothing. EXECUTE: app_admin_api only.';

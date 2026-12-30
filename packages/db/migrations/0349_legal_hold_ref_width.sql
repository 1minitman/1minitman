-- 0349 · GAP-MOD16-69 (P-1291, TRX-1065): legal hold references past LH-999.
-- Phase: expand. One function and one column default; no data change.
--
-- `legal_holds.public_ref` defaulted to 'LH-' || lpad(n, 3, '0'), and lpad cuts a longer value, so
-- hold 1,000 got 'LH-100' (a UNIQUE clash with hold 100) and the insert failed: the GAP-MOD01-33
-- pattern, fixed for incident refs by 0188. The same fix: a pure formatter of the sequence value
-- that pads to at least three digits and never cuts (LH-001 … LH-999, LH-1000, LH-10000 and on),
-- called once per row with one nextval(). Below 1,000 the refs are exactly what the old default
-- wrote, so every existing row keeps its ref (no data rewrite) and refs already given out stay one
-- format family (LH-nnn of B44; the tests read `^LH-\d+$`). No CHECK or contract pattern
-- constrains the column, and none is added; lookups compare the text as stored.
--
-- Grants: as 0326 does for every function of ours, nothing for PUBLIC; EXECUTE for the three app
-- logins, as security_incident_ref(bigint) has, since a column default runs with the inserting
-- role's rights (roles.sql carries the same grant for a fresh database).
--
-- Run notes
--   * Data rows unchanged: the default applies to new rows only. Small table; no lock beyond the
--     ALTER's brief one, inside the migrator's one transaction.
--   * Safe to run a second time (CREATE OR REPLACE; the default and the grants are set again to the
--     same values).
--   * Down: set the old default back ('LH-' || lpad(nextval('legal_hold_ref_seq')::text, 3, '0'))
--     and drop legal_hold_ref(bigint).

CREATE OR REPLACE FUNCTION legal_hold_ref(n bigint)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT 'LH-' || lpad(n::text, greatest(3, length(n::text)), '0')
$$;
COMMENT ON FUNCTION legal_hold_ref(bigint) IS 'GAP-MOD16-69 (0349): the LH-nnn reference of legal hold n, at least three digits and never cut (LH-042, LH-1000). The default of legal_holds.public_ref.';

REVOKE ALL ON FUNCTION legal_hold_ref(bigint) FROM PUBLIC;
DO $$
DECLARE
  login text;
BEGIN
  FOREACH login IN ARRAY ARRAY['app_api', 'app_admin_api', 'app_worker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = login) THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION legal_hold_ref(bigint) TO %I', login);
    END IF;
  END LOOP;
END $$;

ALTER TABLE legal_holds
  ALTER COLUMN public_ref SET DEFAULT legal_hold_ref(nextval('legal_hold_ref_seq'));

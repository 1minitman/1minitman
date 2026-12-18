-- 0188 · MOD-17-DB-01 (P-0594; TRX-379; MOD-17 plan §3.1, §4.4, §8 task 2; ruling R20; TRX-288).
-- Phase: expand. Only what a ruling accepts; everything else in MOD-17 §12 waits (P-0594 lists it).
--
-- 1. The four A32 jobs get their `worker_jobs.cron` (ruling R20: each module seeds its own), each
--    only where no cron is set. The intervals are the catalogue's own `schedule` text of 0001 and
--    plan §3.1: `security.detect` every minute, `ip_rules.sync` every 5 minutes, `edge.import` every
--    15 minutes, `ip_rollups.purge` daily. The daily minute (03:40 UTC, beside the other nightly
--    purges) was this task's choice, approved by the coordinator on 16 Dec 2026 (GAP-MOD17-12).
-- 2. GAP-MOD17-10 (TRX-288, decided 14 Dec 2026): `security_detections.response_approval_id` was
--    ON DELETE SET NULL on a column a CHECK keeps non-null for a `responded` detection, so deleting
--    the approval failed half-way with a CHECK error (23514). The approval a response went out under
--    is a record that must stay (four-eyes, TR §7.1): the key becomes RESTRICT, and the deletion is
--    refused up front with a foreign-key error (23503). Dropped and added again NOT VALID, then
--    validated in its own statement, as 0108 does; ON UPDATE NO ACTION, not DEFERRABLE, as before.
-- 3. GAP-MOD01-33 (coordinator ruling, 16 Dec 2026: folded into 0188 as an accepted MOD-17 gap):
--    `security_incidents.public_ref` defaulted to 'SI-' || lpad(n, 4, '0'), and lpad cuts a longer
--    value, so incident 10,000 got 'SI-1000' (a UNIQUE clash with incident 1,000) and the insert
--    failed. The new default pads to at least four digits and never cuts: SI-0001 … SI-9999,
--    SI-10000, SI-100000 and on. Below 10,000 the refs are exactly what the old default wrote, so
--    every existing row keeps its ref (no data rewrite) and refs already given out stay one format
--    family (SI-nnnn of A5 / B49; MOD-01's test reads `^SI-\d{4,}$`). The formatter is a pure
--    function of the sequence value, called once per row with one nextval(). No CHECK or contract
--    pattern constrains the column today, and none is added; lookups compare the text as stored.
--
-- Not here: the grants of plan §4.4 are in roles.sql (they follow its blanket grant); GAP-MOD17-01,
-- -02, -04 and -05 were decided by TRX-089 with no schema change (`challenge` dropped for v1, edge
-- traffic read live, ASN from the edge or a local database, only `scope = 'all'` pushed);
-- GAP-MOD17-03 (TRX-053) is a Redis key and GAP-MOD17-06 (TRX-026) a route; GAP-MOD17-07 waits for
-- the owner; GAP-MOD17-08 and -09 are UI.
--
-- Run notes
--   * Data rows unchanged: every row that passes the old key passes the new one. Small table; the
--     migrator's one transaction holds the ADD's lock until commit.
--   * Safe to run a second time (crons only where NULL; the key is found by its column; the
--     function is CREATE OR REPLACE and the default is set again to the same expression).
--   * Down: set the four crons back to NULL; re-add the key ON DELETE SET NULL; set the old
--     public_ref default back and drop security_incident_ref(bigint).

-- 1. The A32 schedules (UTC) ---------------------------------------------------------------------
UPDATE worker_jobs SET cron = '* * * * *'    WHERE name = 'security.detect' AND cron IS NULL;
UPDATE worker_jobs SET cron = '*/5 * * * *'  WHERE name = 'ip_rules.sync' AND cron IS NULL;
UPDATE worker_jobs SET cron = '*/15 * * * *' WHERE name = 'edge.import' AND cron IS NULL;
UPDATE worker_jobs SET cron = '40 3 * * *'   WHERE name = 'ip_rollups.purge' AND cron IS NULL;

-- 2. The approval of a responded detection stays (GAP-MOD17-10, TRX-288) -------------------------
DO $$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN
    SELECT c.conname FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'security_detections'::regclass AND c.contype = 'f'
       AND a.attname = 'response_approval_id'
  LOOP
    EXECUTE format('ALTER TABLE security_detections DROP CONSTRAINT %I', v_name);
  END LOOP;
END $$;
ALTER TABLE security_detections
  ADD CONSTRAINT security_detections_response_approval_id_fkey
  FOREIGN KEY (response_approval_id) REFERENCES admin_approvals(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE security_detections VALIDATE CONSTRAINT security_detections_response_approval_id_fkey;

-- 3. Incident refs past SI-9999 (GAP-MOD01-33) ----------------------------------------------------
CREATE OR REPLACE FUNCTION security_incident_ref(n bigint)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT 'SI-' || lpad(n::text, greatest(4, length(n::text)), '0')
$$;
COMMENT ON FUNCTION security_incident_ref(bigint) IS 'GAP-MOD01-33 (0188): the SI-nnnn reference of incident n, at least four digits and never cut (SI-0042, SI-10000). The default of security_incidents.public_ref.';
ALTER TABLE security_incidents
  ALTER COLUMN public_ref SET DEFAULT security_incident_ref(nextval('security_incident_ref_seq'));

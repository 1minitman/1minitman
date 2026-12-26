-- 0314 · P-1058 (TRX-834): retention that respects legal holds and keeps to its periods.
--
-- From the P-1057 retention survey (coordinator's rulings, 26 Dec 2026):
--   (The two unscheduled jobs the survey found are P-1062's migration 0313.)
--   * M2: a legal hold may now name a job application (scope kind `job_application`, additive), so
--     `applications.purge` can respect it as DB-06 row 24 says.
--   * Rule 1 (every purge checks holds): `purge_onboarding_user()` refuses a member under a hold
--     (`auth.onboarding.purge` skips them first).
--   * M4: monthly partitions are dropped only when the whole month is past its table's retention,
--     and `partitions.retain` ran monthly, so rows lived up to a month and a half past their
--     period, and rows in a `*_default` partition were never dropped. `purge_expired_partition_rows()`
--     deletes the rows past retention, in every attached partition the default one included, and
--     `partitions.retain` runs daily. Whole-month drops are unchanged.
--
--   * Data, one CHECK widened, two functions; safe on a live database and to run a second time.
--   * Down: '0 4 1 * *' for partitions.retain; the CHECK
--     without 'job_application' (after releasing any such hold); 0022's purge_onboarding_user();
--     DROP FUNCTION purge_expired_partition_rows(text, int).

UPDATE worker_jobs SET cron = '5 4 * * *', schedule = 'daily'
 WHERE name = 'partitions.retain' AND cron = '0 4 1 * *';

ALTER TABLE legal_holds
  DROP CONSTRAINT IF EXISTS legal_holds_scope_kind_check,
  ADD CONSTRAINT legal_holds_scope_kind_check
    CHECK (scope_kind IN ('user', 'report', 'conversation', 'contact_submission', 'job_application'));

CREATE OR REPLACE FUNCTION purge_onboarding_user(p_user uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_status text;
  v_pseudonym uuid := gen_random_uuid();  -- one per person, for all of their rows
  v_kept integer;
BEGIN
  SELECT status::text INTO v_status FROM users WHERE id = p_user FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'user % does not exist', p_user USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'onboarding' THEN
    RAISE EXCEPTION 'user % is not in onboarding', p_user USING ERRCODE = '55000';
  END IF;
  -- P-1058 (TRX-834; DB-06 §5 rule 1): a member under a legal hold is never purged.
  IF has_legal_hold('user', p_user) THEN
    RAISE EXCEPTION 'user % is under a legal hold', p_user USING ERRCODE = '55000';
  END IF;
  UPDATE consent_records SET subject_pseudonym = v_pseudonym, user_id = NULL
   WHERE user_id = p_user;
  GET DIAGNOSTICS v_kept = ROW_COUNT;
  DELETE FROM users WHERE id = p_user;
  RETURN v_kept;
END $$;
COMMENT ON FUNCTION purge_onboarding_user(uuid) IS
  'GAP-MOD03-21 (TRX-141): deletes an account still in onboarding; its consent records stay under one fresh pseudonym. Returns the number of consent records kept. Refuses a member under a legal hold (P-1058, TRX-834). SECURITY DEFINER: the worker may run it (roles.sql) but cannot change the ledger itself.';

-- One batch of rows past their table's retention, deleted from the attached partitions (the
-- default one included), by the table's partition key; the caller calls again until a batch is
-- short, each call its own transaction (review of #1026: a backlog is never one long delete). A
-- table with no retention (`monthly_partition_retention()` NULL: aggregate, archive or
-- event-based) is left alone. Returns the rows deleted.
CREATE OR REPLACE FUNCTION purge_expired_partition_rows(p_parent text, p_batch int DEFAULT 5000)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_keep interval := monthly_partition_retention(p_parent);
  v_parent regclass := to_regclass('public.' || p_parent);
  v_column text;
  v_deleted bigint;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 100000 THEN
    RAISE EXCEPTION 'purge_expired_partition_rows: batch % is out of range', p_batch
      USING ERRCODE = '22023';
  END IF;
  IF v_keep IS NULL OR v_parent IS NULL THEN
    RETURN 0;
  END IF;
  SELECT a.attname INTO v_column
    FROM pg_partitioned_table p
    JOIN pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = p.partattrs[0]
   WHERE p.partrelid = v_parent;
  IF v_column IS NULL THEN
    RAISE EXCEPTION 'purge_expired_partition_rows: % is not a partitioned table', p_parent
      USING ERRCODE = '22023';
  END IF;
  -- tableoid with ctid: a ctid alone repeats across partitions.
  EXECUTE format(
    'DELETE FROM %1$s WHERE (tableoid, ctid) IN (SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1 LIMIT $2)',
    v_parent, v_column)
    USING v_keep, p_batch;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE EXECUTE ON FUNCTION purge_expired_partition_rows(text, int) FROM PUBLIC;
COMMENT ON FUNCTION purge_expired_partition_rows(text, int) IS
  'P-1058 (TRX-834): deletes one batch of a monthly-partitioned table''s rows past monthly_partition_retention(), from every attached partition including the default one, by the partition key, and returns the count (the caller repeats until a batch is short); NULL retention leaves the table alone. SECURITY DEFINER: the worker runs it (roles.sql).';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION purge_expired_partition_rows(text, int) TO app_worker;
  END IF;
END $$;

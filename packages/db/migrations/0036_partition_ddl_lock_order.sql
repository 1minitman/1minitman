-- MOD-01-WRK-followup-partition-ddl-deadlock (P-0305; TRX-179; MOD-01 plan v1.75).
--
-- Partition DDL could deadlock with ordinary writes. CREATE TABLE ... PARTITION OF (in
-- ensure_monthly_partitions, migration 0001) locks the parent first and only then the tables its
-- foreign keys point at (SHARE ROW EXCLUSIVE: admin_users for admin_audit_log; users,
-- conversations, meetups, message_effects for messages). DETACH and DROP (in
-- detach_monthly_partition, migration 0008) do the same with ACCESS EXCLUSIVE, on the tables
-- whose foreign keys point at the parent too. A writer takes them the other way round: an admin
-- action changes admin_users, then writes its audit row in the same transaction. CI hit it on
-- 11 Dec 2026 (40P01, CREATE ... PARTITION OF admin_audit_log against an admin_users write, and
-- DETACH PARTITION against DELETE FROM admin_users). Either side can be the deadlock victim,
-- so a live admin request could fail while partitions.ensure runs.
--
-- 1. lock_partitioned_table_for_ddl(): takes every lock the DDL will take, before the DDL and in
--    one order: the related tables (from pg_constraint, both directions, sorted by name), each in
--    the strongest mode the DDL takes on it, then the parent. Writers change the related table
--    before the audit or message row, so they no longer meet the DDL holding the parent. No lock
--    is taken twice in a weaker mode first, so there is no upgrade.
-- 2. Both functions take their locks under a lock_timeout of half the server's deadlock_timeout
--    (500 ms at most). Any writer order the lock order misses is broken by the timeout before
--    PostgreSQL's deadlock check runs, so the DDL gives up, not the writer. The DDL then
--    retries, up to 5 tries with a short random pause; the failed try's locks go with its
--    sub-transaction. After the 5th it raises 55P03 (lock_not_available) and the job's own retry
--    takes over (pg-boss, MOD-00 plan section 4.2 rule 5). The caller's lock_timeout is put back.
-- Signatures, owners, grants and SECURITY DEFINER stay as migrations 0006 and 0008 set them.

CREATE OR REPLACE FUNCTION lock_partitioned_table_for_ddl(p_parent regclass, p_detach boolean)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rel, max(strength) AS strength
      FROM (
        -- Tables the parent's foreign keys point at.
        SELECT c.confrelid AS rel, CASE WHEN p_detach THEN 2 ELSE 1 END AS strength
          FROM pg_constraint c
         WHERE c.contype = 'f' AND c.conrelid = p_parent
        UNION ALL
        -- Tables whose foreign keys point at the parent.
        SELECT c.conrelid, CASE WHEN p_detach THEN 2 ELSE 0 END
          FROM pg_constraint c
         WHERE c.contype = 'f' AND c.confrelid = p_parent
      ) related
     WHERE rel <> p_parent
     GROUP BY rel
     ORDER BY rel::regclass::text
  LOOP
    EXECUTE format('LOCK TABLE ONLY %s IN %s MODE', r.rel::regclass,
                   (ARRAY['ACCESS SHARE', 'SHARE ROW EXCLUSIVE', 'ACCESS EXCLUSIVE'])[r.strength + 1]);
  END LOOP;
  EXECUTE format('LOCK TABLE ONLY %s IN ACCESS EXCLUSIVE MODE', p_parent);
END $$;
COMMENT ON FUNCTION lock_partitioned_table_for_ddl(regclass, boolean) IS 'Takes, in one order, every lock partition DDL on p_parent takes: the tables related to it by foreign key in either direction (sorted by name; for CREATE ... PARTITION OF the strongest mode it takes on each, for DETACH and DROP (p_detach) ACCESS EXCLUSIVE), then the parent. Called by ensure_monthly_partitions and detach_monthly_partition before their DDL. Migration 0036 (TRX-179).';
REVOKE EXECUTE ON FUNCTION lock_partitioned_table_for_ddl(regclass, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION ensure_monthly_partitions(p_parent text, p_from date, p_months int)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_start date := date_trunc('month', p_from)::date;
  v_lo date; v_hi date; v_name text; v_made int := 0;
  v_tries constant int := 5;
  v_wait text := least(500, extract(epoch FROM current_setting('deadlock_timeout')::interval) * 500)::int || 'ms';
  v_caller text := current_setting('lock_timeout');
BEGIN
  FOR i IN 0 .. p_months - 1 LOOP
    v_lo := (v_start + make_interval(months => i))::date;
    v_hi := (v_start + make_interval(months => i + 1))::date;
    v_name := p_parent || '_p' || to_char(v_lo, 'YYYYMM');
    CONTINUE WHEN to_regclass(v_name) IS NOT NULL;
    FOR v_try IN 1 .. v_tries LOOP
      BEGIN
        PERFORM set_config('lock_timeout', v_wait, true);
        PERFORM lock_partitioned_table_for_ddl(p_parent::regclass, false);
        IF to_regclass(v_name) IS NULL THEN  -- another run may have made it meanwhile
          EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
                         v_name, p_parent, v_lo::timestamptz, v_hi::timestamptz);
          v_made := v_made + 1;
        END IF;
        PERFORM set_config('lock_timeout', v_caller, true);
        EXIT;
      EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
        IF v_try = v_tries THEN
          RAISE EXCEPTION 'ensure_monthly_partitions: % stayed locked through % tries of %', v_name, v_tries, v_wait
            USING ERRCODE = '55P03', HINT = 'Writers held the tables; the job retries later.';
        END IF;
        PERFORM pg_sleep(0.05 * v_try + random() * 0.1);
      END;
    END LOOP;
  END LOOP;
  RETURN v_made;
END $$;
COMMENT ON FUNCTION ensure_monthly_partitions(text, date, int) IS 'Creates missing monthly partitions <parent>_pYYYYMM. Job: partitions.ensure (monthly). Takes its locks through lock_partitioned_table_for_ddl under a lock_timeout of half the deadlock_timeout (500 ms at most), up to 5 tries, then raises 55P03 (migration 0036, TRX-179). Old partitions are detached and archived by retention jobs.';

CREATE OR REPLACE FUNCTION detach_monthly_partition(p_parent text, p_month date)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_month date := date_trunc('month', p_month)::date;
  v_keep interval;
  v_name text;
  v_tries constant int := 5;
  v_wait text := least(500, extract(epoch FROM current_setting('deadlock_timeout')::interval) * 500)::int || 'ms';
  v_caller text := current_setting('lock_timeout');
BEGIN
  IF p_month IS NULL OR p_month <> v_month THEN
    RAISE EXCEPTION 'detach_monthly_partition: % is not the first day of a month', p_month
      USING ERRCODE = '22023';
  END IF;
  IF v_month >= date_trunc('month', now())::date THEN
    RAISE EXCEPTION 'detach_monthly_partition: refusing the current or a future month (%)', v_month
      USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_partitioned_table pt JOIN pg_class c ON c.oid = pt.partrelid
     WHERE c.relname = p_parent AND c.relnamespace = 'public'::regnamespace
  ) THEN
    RAISE EXCEPTION 'detach_monthly_partition: % is not a partitioned table', p_parent
      USING ERRCODE = '42P01';
  END IF;

  v_keep := monthly_partition_retention(p_parent);
  IF v_keep IS NULL THEN
    RETURN 'held';
  END IF;
  -- The whole month must lie before the retention horizon.
  IF (v_month + interval '1 month') > now() - v_keep THEN
    RETURN 'kept';
  END IF;

  v_name := p_parent || '_p' || to_char(v_month, 'YYYYMM');
  IF NOT EXISTS (
    SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = format('public.%I', p_parent)::regclass AND c.relname = v_name
  ) THEN
    RETURN 'absent';
  END IF;
  FOR v_try IN 1 .. v_tries LOOP
    BEGIN
      PERFORM set_config('lock_timeout', v_wait, true);
      PERFORM lock_partitioned_table_for_ddl(format('public.%I', p_parent)::regclass, true);
      IF NOT EXISTS (  -- another run may have dropped it meanwhile
        SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = format('public.%I', p_parent)::regclass AND c.relname = v_name
      ) THEN
        PERFORM set_config('lock_timeout', v_caller, true);
        RETURN 'absent';
      END IF;
      EXECUTE format('ALTER TABLE %I DETACH PARTITION %I', p_parent, v_name);
      EXECUTE format('DROP TABLE %I', v_name);
      PERFORM set_config('lock_timeout', v_caller, true);
      RETURN 'dropped';
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      IF v_try = v_tries THEN
        RAISE EXCEPTION 'detach_monthly_partition: % stayed locked through % tries of %', v_name, v_tries, v_wait
          USING ERRCODE = '55P03', HINT = 'Writers held the tables; the job retries later.';
      END IF;
      PERFORM pg_sleep(0.05 * v_try + random() * 0.1);
    END;
  END LOOP;
END $$;
COMMENT ON FUNCTION detach_monthly_partition(text, date) IS 'Job partitions.retain (TRX-055): detaches and drops the monthly partition <parent>_pYYYYMM once the whole month is past monthly_partition_retention(). Returns dropped, kept (inside retention), held (table never dropped) or absent. Refuses the current or a future month. Takes its locks through lock_partitioned_table_for_ddl under a lock_timeout of half the deadlock_timeout (500 ms at most), up to 5 tries, then raises 55P03 (migration 0036, TRX-179). SECURITY DEFINER; EXECUTE for app_worker only. Migration 0008.';

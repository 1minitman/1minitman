-- 0008 · partitions.retain and backups.dump (MOD-00-WRK-02; TRX-055, TRX-049, ruling R20).
--
-- 1. monthly_partition_retention(): how long each monthly-partitioned table keeps its rows when
--    they are then deleted. Values from the table comments of schema v3.4 and 1MM-DB-06 section 5:
--      api_request_samples     14 days     ("Retention 14 days")
--      api_request_ip_rollups  30 days     ("deletes buckets older than 30 days")
--      feed_impressions        90 days     ("retention 90 days")
--      edge_security_events    90 days     ("Retention 90 days")
--      api_request_rollups     13 months   ("retention 13 months")
--    NULL means the job never drops a partition of the table: analytics_events (aggregated after
--    13 months, and no aggregation exists yet), admin_audit_log (7 years, then cold storage, not
--    built), messages and group_messages (no age-based retention). GAP-MOD00-40.
-- 2. detach_monthly_partition(): the one DDL action of partitions.retain (TRX-055), in the
--    SECURITY DEFINER pattern of migration 0006. It re-checks everything itself, so a caller
--    can never drop a partition that is current, in the future or inside its retention.
-- 3. The cron of the two MOD-00 jobs that had none (R20).

CREATE OR REPLACE FUNCTION monthly_partition_retention(p_parent text)
RETURNS interval LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_parent
    WHEN 'api_request_samples'    THEN interval '14 days'
    WHEN 'api_request_ip_rollups' THEN interval '30 days'
    WHEN 'feed_impressions'       THEN interval '90 days'
    WHEN 'edge_security_events'   THEN interval '90 days'
    WHEN 'api_request_rollups'    THEN interval '13 months'
  END
$$;
COMMENT ON FUNCTION monthly_partition_retention(text) IS 'How long a monthly-partitioned table keeps rows that are then deleted (table comments, 1MM-DB-06 section 5). NULL: partitions.retain never drops its partitions (aggregate, archive or no age-based retention). Migration 0008.';

CREATE OR REPLACE FUNCTION detach_monthly_partition(p_parent text, p_month date)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_month date := date_trunc('month', p_month)::date;
  v_keep interval;
  v_name text;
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

  -- DETACH takes an exclusive lock on the parent: wait briefly, never queue traffic behind it.
  PERFORM set_config('lock_timeout', '5s', true);
  EXECUTE format('ALTER TABLE %I DETACH PARTITION %I', p_parent, v_name);
  EXECUTE format('DROP TABLE %I', v_name);
  RETURN 'dropped';
END $$;
COMMENT ON FUNCTION detach_monthly_partition(text, date) IS 'Job partitions.retain (TRX-055): detaches and drops the monthly partition <parent>_pYYYYMM once the whole month is past monthly_partition_retention(). Returns dropped, kept (inside retention), held (table never dropped) or absent. Refuses the current or a future month. SECURITY DEFINER; EXECUTE for app_worker only. Migration 0008.';
REVOKE EXECUTE ON FUNCTION detach_monthly_partition(text, date) FROM PUBLIC;

-- R20: each module seeds the cron of its own jobs (UTC). Recommendations (GAP-MOD00-40): the dump
-- at 02:00 every night, and retention at 04:00 on the 1st, after the dump of that night (which
-- becomes the monthly copy) and after partitions.ensure at 03:00.
UPDATE worker_jobs SET cron = '0 2 * * *' WHERE name = 'backups.dump'      AND cron IS NULL;
UPDATE worker_jobs SET cron = '0 4 1 * *' WHERE name = 'partitions.retain' AND cron IS NULL;

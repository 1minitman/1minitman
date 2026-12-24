-- 0203 · MOD-18-WRK-01 `stats.refresh` (P-0654; TRX-435). Phase: expand. One function is added and
-- one catalogue row gets its cron; nothing is dropped or changed.
--
-- The six analytics views (mv_admin_daily_kpis, mv_admin_daily_kpis_by_country, mv_moderation_sla,
-- mv_city_weekly_joins, mv_active_users_daily, mv_revenue_daily) are refreshed by the worker job
-- stats.refresh. In PostgreSQL 16 only a view's owner may REFRESH it (the MAINTAIN privilege comes
-- in 17), and the views belong to the migration owner, so the worker refreshes them through:
--
-- refresh_stats_view(view): a definer that refuses any name but the six (22023), takes a
-- transaction-level advisory lock keyed on the view and answers false without refreshing when
-- another transaction holds it (a slow refresh is never stacked by the next tick), and otherwise
-- runs REFRESH MATERIALIZED VIEW CONCURRENTLY (each view has a unique index) and answers true. The
-- name reaches the statement only after the whitelist, through format('%I').
--
-- The job runs every five minutes, the finest cadence of MOD-18 plan §4.2; which views are due on
-- a run is the worker's (TRX-435).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grant (app_worker only) lives
--     there. This file names no role.
--   * Safe to run a second time: only a NULL cron is set, so a schedule an editor changed is kept.

CREATE OR REPLACE FUNCTION refresh_stats_view(p_view text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_view IS NULL OR p_view NOT IN ('mv_admin_daily_kpis', 'mv_admin_daily_kpis_by_country',
                                       'mv_moderation_sla', 'mv_city_weekly_joins',
                                       'mv_active_users_daily', 'mv_revenue_daily') THEN
    RAISE EXCEPTION 'not a stats view: %', p_view USING ERRCODE = '22023';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtext('stats.refresh:' || p_view)) THEN
    RETURN false;
  END IF;
  EXECUTE format('REFRESH MATERIALIZED VIEW CONCURRENTLY %I', p_view);
  RETURN true;
END $$;
COMMENT ON FUNCTION refresh_stats_view(text) IS 'Refreshes one of the six analytics views concurrently for the worker job stats.refresh (only the owner may REFRESH in PostgreSQL 16); any other name is 22023; false, without refreshing, while another transaction holds that view''s advisory lock. Migration 0203 (TRX-435).';
REVOKE ALL ON FUNCTION refresh_stats_view(text) FROM PUBLIC;

UPDATE worker_jobs SET cron = '*/5 * * * *' WHERE name = 'stats.refresh' AND cron IS NULL;

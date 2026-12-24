-- 0275 · MOD-18-API-03 (P-0957; TRX-732, TRX-090; GAP-MOD18-06; coordinator rulings of 24 Dec 2026).
-- Phase: expand. One materialized view is recreated, one table is added and one function body is
-- replaced; nothing a reader uses is dropped.
--
-- 1. mv_admin_daily_kpis_by_country (GAP-MOD18-06, TRX-090): `matches` counted both kinds, while
--    mv_admin_daily_kpis.matches counts kind = 'match' only, so the Matches tile changed meaning
--    when a market was chosen. It is recreated with `matches` filtered to kind = 'match' and a new
--    `maybe_matches` column. The member's country is now users.country (coordinator, 24 Dec 2026):
--    the one the analytics scope (memberScopeSql) and the A34 tabs use, filled for older members by
--    migration 0266; profiles.country is no longer read here. Same 90 days, same columns otherwise,
--    same unique index (REFRESH CONCURRENTLY needs it), populated before the transaction ends.
--
-- 2. stats_view_refreshes (rule 16: a period tile returns its view's last refresh time as `as_of`;
--    PostgreSQL keeps no such time): one row per analytics view, written by refresh_stats_view()
--    after each refresh. The overview reads it (P-0970).
--
-- 3. refresh_stats_view(): the body of 0203, unchanged but for the write to stats_view_refreshes
--    after the refresh, with the same SECURITY DEFINER, pinned search_path and REVOKE FROM PUBLIC.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file. roles.sql revokes the member API's privileges
--     on the recreated view and on stats_view_refreshes, keeps app_readonly's SELECT on the view and
--     the worker's EXECUTE on the function, and leaves the table's writes to the function's owner.
--     This file names no role.
--   * Not safe to run twice as a whole (CREATE TABLE); the runner applies it once.

DROP MATERIALIZED VIEW mv_admin_daily_kpis_by_country;

-- v3.1 C.1-19 Overview KPIs by country (member country = users.country since 0275).
CREATE MATERIALIZED VIEW mv_admin_daily_kpis_by_country AS
WITH signups AS (
  SELECT u.created_at::date AS day, coalesce(u.country::text, 'ZZ') AS country, count(*) AS signups
  FROM users u
  WHERE u.created_at >= date_trunc('day', now()) - interval '89 days' GROUP BY 1, 2),
verified AS (
  SELECT u.verified_at::date AS day, coalesce(u.country::text, 'ZZ') AS country, count(*) AS verified
  FROM users u
  WHERE u.verified_at >= date_trunc('day', now()) - interval '89 days' GROUP BY 1, 2),
matched AS (
  SELECT m.created_at::date AS day, coalesce(u.country::text, 'ZZ') AS country,
         count(*) FILTER (WHERE m.kind = 'match') AS matches,
         count(*) FILTER (WHERE m.kind = 'maybe') AS maybe_matches
  FROM matches m LEFT JOIN users u ON u.id = m.user_a
  WHERE m.created_at >= date_trunc('day', now()) - interval '89 days' GROUP BY 1, 2),
msgs AS (
  SELECT msg.created_at::date AS day, coalesce(u.country::text, 'ZZ') AS country, count(*) AS messages_sent
  FROM messages msg LEFT JOIN users u ON u.id = msg.sender_id
  WHERE msg.created_at >= date_trunc('day', now()) - interval '89 days' AND msg.kind <> 'system' GROUP BY 1, 2),
intros AS (
  SELECT s.ends_at::date AS day, coalesce(u.country::text, 'ZZ') AS country, count(*) AS intros_completed
  FROM intro_sessions s LEFT JOIN users u ON u.id = s.user_a
  WHERE s.ends_at >= date_trunc('day', now()) - interval '89 days' AND s.status IN ('ended','decided') GROUP BY 1, 2),
rep AS (
  SELECT r.created_at::date AS day, coalesce(u.country::text, 'ZZ') AS country, count(*) AS reports
  FROM reports r LEFT JOIN users u ON u.id = r.reported_user_id
  WHERE r.created_at >= date_trunc('day', now()) - interval '89 days' GROUP BY 1, 2),
rev AS (
  SELECT t.occurred_at::date AS day, coalesce(u.country::text, 'ZZ') AS country, sum(t.amount_usd_cents) AS gross_usd_cents
  FROM transactions t LEFT JOIN users u ON u.id = t.user_id
  WHERE t.occurred_at >= date_trunc('day', now()) - interval '89 days' AND t.status = 'succeeded'
    AND t.kind IN ('purchase','renewal','upgrade','trial_conversion') GROUP BY 1, 2),
keys AS (
  SELECT day, country FROM signups UNION SELECT day, country FROM verified UNION SELECT day, country FROM matched
  UNION SELECT day, country FROM msgs UNION SELECT day, country FROM intros UNION SELECT day, country FROM rep
  UNION SELECT day, country FROM rev)
SELECT k.day, k.country,
       coalesce(su.signups, 0) AS signups, coalesce(v.verified, 0) AS verified, coalesce(ma.matches, 0) AS matches,
       coalesce(ms.messages_sent, 0) AS messages_sent, coalesce(i.intros_completed, 0) AS intros_completed,
       coalesce(r.reports, 0) AS reports, coalesce(rv.gross_usd_cents, 0) AS gross_usd_cents,
       coalesce(ma.maybe_matches, 0) AS maybe_matches
FROM keys k
LEFT JOIN signups su ON su.day = k.day AND su.country = k.country
LEFT JOIN verified v ON v.day = k.day AND v.country = k.country
LEFT JOIN matched ma ON ma.day = k.day AND ma.country = k.country
LEFT JOIN msgs ms ON ms.day = k.day AND ms.country = k.country
LEFT JOIN intros i ON i.day = k.day AND i.country = k.country
LEFT JOIN rep r ON r.day = k.day AND r.country = k.country
LEFT JOIN rev rv ON rv.day = k.day AND rv.country = k.country
WITH NO DATA;
CREATE UNIQUE INDEX uq_mv_kpis_country ON mv_admin_daily_kpis_by_country (day, country);
COMMENT ON MATERIALIZED VIEW mv_admin_daily_kpis_by_country IS 'v3.1 A33 overview with a country filter (90 days; member country = users.country, ZZ = none). matches counts kind = ''match'' only, as mv_admin_daily_kpis does, and maybe_matches kind = ''maybe'' (TRX-090, migration 0275). The API applies the viewing admin''s country scope. Refresh CONCURRENTLY every 15 min (stats.refresh).';
REFRESH MATERIALIZED VIEW mv_admin_daily_kpis_by_country;

CREATE TABLE stats_view_refreshes (
  view_name    text PRIMARY KEY CHECK (view_name IN ('mv_admin_daily_kpis', 'mv_admin_daily_kpis_by_country',
                                                     'mv_moderation_sla', 'mv_city_weekly_joins',
                                                     'mv_active_users_daily', 'mv_revenue_daily')),
  refreshed_at timestamptz NOT NULL
);
COMMENT ON TABLE stats_view_refreshes IS 'When each analytics view was last refreshed (MOD-18 rule 16: the overview''s as_of). Written only by refresh_stats_view() (stats.refresh) after a refresh; read by the admin API. No row until a view''s first refresh. Migration 0275 (TRX-732). PII: none.';
INSERT INTO stats_view_refreshes (view_name, refreshed_at) VALUES ('mv_admin_daily_kpis_by_country', now());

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
  INSERT INTO stats_view_refreshes (view_name, refreshed_at) VALUES (p_view, now())
    ON CONFLICT (view_name) DO UPDATE SET refreshed_at = EXCLUDED.refreshed_at;
  RETURN true;
END $$;
COMMENT ON FUNCTION refresh_stats_view(text) IS 'Refreshes one of the six analytics views concurrently for the worker job stats.refresh (only the owner may REFRESH in PostgreSQL 16) and records the time in stats_view_refreshes (rule 16, migration 0275); any other name is 22023; false, without refreshing, while another transaction holds that view''s advisory lock. Migrations 0203 (TRX-435) and 0275 (TRX-732).';
REVOKE ALL ON FUNCTION refresh_stats_view(text) FROM PUBLIC;

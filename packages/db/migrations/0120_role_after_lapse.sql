-- 0120 · MOD-10-API-07 (P-0514; TRX-301; MOD-10 plan §4.3 rules 10 and 11, §8 task 8).
--
-- role_after_lapse(member, subscription, at): the role and plan the member will hold at `at` once
-- the named subscription has lapsed. It is compute_member_role() (baseline) with that
-- subscription's own grants left out, so a grant without an end date (billing.sync may write one)
-- still drops away. BL6 (PUT /v1/me/lapse-choices) reads the new role's limits from it
-- (`media.photos_max`, `media.clips_max`, `chat.open_conversations` in role_entitlements).
--
-- Read-only and not a definer: it reads `users`, `entitlement_grants`, `plans` and
-- `badge_applications`, which the logins already read. EXECUTE is taken from PUBLIC; roles/roles.sql
-- grants it to the member API (BL6) and the worker (billing.grace). Nothing here changes a role or a grant;
-- the lapse itself is billing.grace's (MOD-10-WRK-01), through the entitlement service.

CREATE OR REPLACE FUNCTION role_after_lapse(p_user uuid, p_subscription uuid, p_at timestamptz)
RETURNS TABLE (role member_role_t, plan plan_t)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH u AS (SELECT id, is_verified FROM users WHERE id = p_user),
  best AS (
    SELECT g.plan_code
    FROM entitlement_grants g JOIN plans p ON p.code = g.plan_code
    WHERE g.user_id = p_user AND g.revoked_at IS NULL AND g.plan_code IS NOT NULL
      AND g.starts_at <= p_at AND (g.ends_at IS NULL OR g.ends_at > p_at)
      AND NOT (g.source = 'subscription' AND g.source_id IS NOT DISTINCT FROM p_subscription)
    ORDER BY p.rank DESC
    LIMIT 1)
  SELECT
    CASE
      WHEN u.is_verified AND (SELECT plan_code FROM best) = 'gold'    THEN 'SUPER'::member_role_t
      WHEN u.is_verified AND (SELECT plan_code FROM best) = 'premium' THEN 'CLASSIC'::member_role_t
      WHEN u.is_verified THEN 'ACTIVE'::member_role_t
      WHEN EXISTS (SELECT 1 FROM badge_applications b
                   WHERE b.user_id = p_user AND b.status IN ('submitted','in_review','needs_fix'))
           THEN 'PENDING_REVIEW'::member_role_t
      ELSE 'BASIC'::member_role_t
    END,
    CASE WHEN u.is_verified THEN coalesce((SELECT plan_code FROM best), 'free'::plan_t) ELSE 'free'::plan_t END
  FROM u;
$$;
REVOKE EXECUTE ON FUNCTION role_after_lapse(uuid, uuid, timestamptz) FROM PUBLIC;
COMMENT ON FUNCTION role_after_lapse(uuid, uuid, timestamptz) IS 'The role and plan at p_at once subscription p_subscription has lapsed: compute_member_role() without that subscription''s grants (MOD-10 rules 10 and 11, BL6 limits, P-0514, TRX-301). Read-only.';

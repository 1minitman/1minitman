-- 0365 · P-1366 (TRX-1141, GAP-MOD13-14): LG5 shows the emergency number of the member's country.
-- Phase: expand; one function replaced (two output columns added), no table change.
--
-- MOD-13 plan §4.1 lists the emergency number on LG5, the trusted contact's page, and the page may
-- show only what `meetup_share_view(token_hash)` returns (rule 19). The function returned no country
-- or number. Rule 21's number is for where help is needed (coordinator, 31 Dec 2026): the country
-- is the meet-up venue's (`venues.city_id` → `cities.country`), or the sharing member's
-- `users.country` only when the venue has no city. It now adds:
--   * `emergency_country`: that country's code, so the page can say whose number it is (the
--     contact may be elsewhere); null when neither is known;
--   * `emergency_number`: its `countries.emergency_number`, or null when it has none or there is no
--     country (rule 21: no number is shown rather than a guess);
--   * `emergency_number_verified`: whether an admin confirmed that number
--     (`emergency_number_verified_at IS NOT NULL`); false when there is no number. The page says
--     "unverified" for a number that is not (rule 21).
-- Both are the country's public data, not the member's, so they are returned whatever the check-in
-- state; the member's phone and coarse location stay behind an alert as before. Everything else is
-- as 0299. Added output columns cannot be replaced in place, so 0299's function is dropped first
-- (only while it lacks `emergency_country`); the comment, PUBLIC's revoke and the member API's EXECUTE
-- (guarded; roles.sql repeats it) are set again. `meetup_share_viewed()` calls it by name and needs
-- no change.
--
-- Run notes
--   * Safe to run a second time: the function is dropped only while it lacks
--     `emergency_country`, then replaced in place.
--   * Down: re-run 0299's section 4 and `pnpm db:roles`.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc
              WHERE oid = to_regprocedure('meetup_share_view(sha256_hash)')
                AND NOT ('emergency_country' = ANY (proargnames))) THEN
    DROP FUNCTION meetup_share_view(sha256_hash);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION meetup_share_view(p_token_hash sha256_hash)
RETURNS TABLE (meetup_title text, starts_at timestamptz, ends_at timestamptz,
               venue_name text, venue_area text, venue_longitude double precision,
               venue_latitude double precision, match_nickname text, match_verified boolean,
               alerted boolean, member_phone text, coarse_longitude double precision,
               coarse_latitude double precision, emergency_country text,
               emergency_number text, emergency_number_verified boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_hours int;
BEGIN
  -- `share_link.expiry_hours_after` (seeded 24): a link shows nothing once the meet-up ended more
  -- than this long ago, whatever its own expires_at says. Missing or unreadable: nothing is shown.
  SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::int END INTO v_hours
    FROM public.remote_config WHERE key = 'share_link.expiry_hours_after';
  IF v_hours IS NULL OR v_hours < 0 THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT m.title, m.starts_at, m.ends_at,
         v.name, v.area, ST_X(v.location::geometry), ST_Y(v.location::geometry),
         op.nickname, o.is_verified,
         (c.status IN ('alerted', 'escalated')),
         CASE WHEN c.status IN ('alerted', 'escalated') THEN ph.e164::text END,
         CASE WHEN c.status IN ('alerted', 'escalated') AND c.last_coarse_location IS NOT NULL
              THEN round(ST_X(c.last_coarse_location::geometry)::numeric, 2)::double precision END,
         CASE WHEN c.status IN ('alerted', 'escalated') AND c.last_coarse_location IS NOT NULL
              THEN round(ST_Y(c.last_coarse_location::geometry)::numeric, 2)::double precision END,
         ct.iso2::text,
         ct.emergency_number,
         COALESCE(ct.emergency_number IS NOT NULL AND ct.emergency_number_verified_at IS NOT NULL,
                  false)
    FROM public.meetup_shares s
    JOIN public.trusted_contacts t ON t.id = s.trusted_contact_id
    JOIN public.meetups m ON m.id = s.meetup_id
    JOIN public.venues v ON v.id = m.venue_id
    JOIN public.users sm ON sm.id = s.user_id
    LEFT JOIN public.cities vc ON vc.id = v.city_id
    LEFT JOIN public.countries ct ON ct.iso2 = COALESCE(vc.country, sm.country)
    LEFT JOIN public.conversations cv ON cv.id = m.conversation_id
    LEFT JOIN public.users o
      ON o.id = CASE WHEN cv.user_a = s.user_id THEN cv.user_b ELSE cv.user_a END
    LEFT JOIN public.profiles op ON op.user_id = o.id
    LEFT JOIN public.safety_checkins c ON c.meetup_id = m.id AND c.user_id = s.user_id
    LEFT JOIN LATERAL (
      SELECT p.e164 FROM public.phone_numbers p
       WHERE p.user_id = s.user_id AND p.verified_at IS NOT NULL AND p.released_at IS NULL
       ORDER BY p.verified_at DESC LIMIT 1) ph ON true
   WHERE s.token_hash = p_token_hash
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
     AND t.status = 'active' AND t.user_id = s.user_id
     AND m.status <> 'cancelled'
     AND m.ends_at + make_interval(hours => v_hours) > now();
END $$;
COMMENT ON FUNCTION meetup_share_view(sha256_hash) IS
  'P-0543 (TRX-328): LG5 for a trusted contact, by token hash. A live share only (not revoked or expired, contact active, meet-up not cancelled, within share_link.expiry_hours_after of its end). The match by nickname and verified flag only, never a legal name (P-1030). The member''s phone and coarse location (two decimals) only once their check-in is alerted or escalated. The emergency number of the venue''s country (the member''s when the venue has no city), its country code and whether it is verified, always (P-1366; null and false when there is none). Read-only.';
REVOKE ALL ON FUNCTION meetup_share_view(sha256_hash) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION meetup_share_view(sha256_hash) TO app_api;
  END IF;
END $$;

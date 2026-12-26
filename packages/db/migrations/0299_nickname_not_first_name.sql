-- 0299 · P-1030 (TRX-806): a match is named by nickname, never by legal first name, as ruled by
-- api-coordinator on 25 Dec 2026.
-- Phase: expand; data rewritten in place, two catalogue notes, one function replaced (one output
-- column renamed), no table change.
--
-- N03 ("It's a match with {name}") put the other member's `users.first_name` in `params.name`, and
-- LG5, the trusted contact's page, showed the match's first name. Both now use `profiles.nickname`
-- (the API changes in the same task); this file brings the stored rows and the read in line:
-- 1. `inbox_items` of template N03: `params.name` becomes the other member's current nickname. The
--    match is `params.match_id`; the other member is whichever of `matches.user_a` and `user_b` is
--    not the row's `user_id`. A row whose match or nickname cannot be found is left as it is.
-- 2. `notifications` of template N03 not yet sent (`queued`, `batched`, `throttled`): the same.
--    Sent rows are the delivery log and are not rewritten.
-- 3. The catalogue notes (`i18n_strings.description`) of `n03.title` and `n04.title` say
--    "nickname" where 0034 said "first name". Values are not touched.
-- 4. `meetup_share_view(token_hash)` (0142): `match_first_name` becomes `match_nickname`, the
--    partner's `profiles.nickname`; everything else as 0142. A renamed output column cannot be
--    replaced in place, so the 0142 function is dropped first (only while it still has the old
--    column); the comment, PUBLIC's revoke and the member API's EXECUTE (guarded; roles.sql
--    repeats it) are set again. `meetup_share_viewed()` calls it by name and needs no change.
--
-- Run notes
--   * Safe to run a second time: each UPDATE is keyed and skips rows already rewritten, and the
--     function is dropped only while it has 0142's column, then replaced in place.
--   * Down: re-run 0142's section 2 for `meetup_share_view` and `pnpm db:roles`; the old notes are
--     in 0034. The rewritten names are not restored (the first names were the defect).

-- 1 ------------------------------------------------------------------------------------------
UPDATE inbox_items i
   SET params = jsonb_set(i.params, '{name}', to_jsonb(p.nickname))
  FROM matches m, profiles p
 WHERE i.template_code = 'N03'
   AND m.id = CASE WHEN (i.params ->> 'match_id')
                          ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   THEN (i.params ->> 'match_id')::uuid END
   AND i.user_id IN (m.user_a, m.user_b)
   AND p.user_id = CASE WHEN m.user_a = i.user_id THEN m.user_b ELSE m.user_a END
   AND i.params -> 'name' IS DISTINCT FROM to_jsonb(p.nickname);

-- 2 ------------------------------------------------------------------------------------------
UPDATE notifications n
   SET params = jsonb_set(n.params, '{name}', to_jsonb(p.nickname))
  FROM matches m, profiles p
 WHERE n.template_code = 'N03'
   AND n.status IN ('queued', 'batched', 'throttled')
   AND m.id = CASE WHEN (n.params ->> 'match_id')
                          ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   THEN (n.params ->> 'match_id')::uuid END
   AND n.user_id IN (m.user_a, m.user_b)
   AND p.user_id = CASE WHEN m.user_a = n.user_id THEN m.user_b ELSE m.user_a END
   AND n.params -> 'name' IS DISTINCT FROM to_jsonb(p.nickname);

-- 3 ------------------------------------------------------------------------------------------
UPDATE i18n_strings
   SET description = replace(description, 'first name', 'nickname')
 WHERE key IN ('n03.title', 'n04.title')
   AND description LIKE '%first name%';

-- 4 ------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc
              WHERE oid = to_regprocedure('meetup_share_view(sha256_hash)')
                AND 'match_first_name' = ANY (proargnames)) THEN
    DROP FUNCTION meetup_share_view(sha256_hash);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION meetup_share_view(p_token_hash sha256_hash)
RETURNS TABLE (meetup_title text, starts_at timestamptz, ends_at timestamptz,
               venue_name text, venue_area text, venue_longitude double precision,
               venue_latitude double precision, match_nickname text, match_verified boolean,
               alerted boolean, member_phone text, coarse_longitude double precision,
               coarse_latitude double precision)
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
              THEN round(ST_Y(c.last_coarse_location::geometry)::numeric, 2)::double precision END
    FROM public.meetup_shares s
    JOIN public.trusted_contacts t ON t.id = s.trusted_contact_id
    JOIN public.meetups m ON m.id = s.meetup_id
    JOIN public.venues v ON v.id = m.venue_id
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
  'P-0543 (TRX-328): LG5 for a trusted contact, by token hash. A live share only (not revoked or expired, contact active, meet-up not cancelled, within share_link.expiry_hours_after of its end). The match by nickname and verified flag only, never a legal name (P-1030). The member''s phone and coarse location (two decimals) only once their check-in is alerted or escalated. Read-only.';
REVOKE ALL ON FUNCTION meetup_share_view(sha256_hash) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION meetup_share_view(sha256_hash) TO app_api;
  END IF;
END $$;

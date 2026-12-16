-- 0142 · MOD-13-DB-followup-meetup-rls (P-0543; TRX-328; GAP-MOD13-13; MOD-13 plan §3.1, §4.3
-- rule 19; TRX-054; api-coordinator 15 Dec 2026). Phase: expand.
-- Row-level security on the member-owned meet-up and safety tables, on the 0135/0139 pattern,
-- before any MOD-13 member route reads them, and the trusted contact's token read. Enabled without
-- FORCE, as in the baseline: the owner runs migrations, and app_worker, app_admin_api and app_backup
-- hold BYPASSRLS, so staff routes (A15, A18) and jobs are unchanged. The API's own checks stay;
-- this is the second line.
--
-- 1. Member reads (app_api, with a member set):
--      meetups                 one the member created, holds an RSVP row for, or (a date) whose
--                              conversation they take part in, or (a group event) of a group they
--                              are an active member of; never one whose creator and the member are
--                              a blocked pair (rule 19)
--      meetup_rsvps            the member's own, and the RSVPs of a meet-up they can read, except a
--                              member they are a blocked pair with (rule 19: a blocked person in the
--                              same group sees neither the event nor your going status)
--      meetup_time_proposals   those of a meet-up they can read
--      meetup_feedback         their own (EV6 is private)
--      safety_checkins         their own (the coarse location is never shown to the other person)
--      meetup_shares           their own
--      safety_escalations      their own; staff through the admin login
--      safety_escalation_updates  none: the desk's timeline is staff-only
--    No member write policy: creating, answering and cancelling meet-ups, check-ins and shares go
--    through the guarded definer functions the MOD-13 API tasks add with their routes, as 0139.
-- 2. LG5, the trusted contact's link, by token through definers, never by a policy that lists rows:
--      meetup_share_view(token_hash)    STABLE, read-only. One row for a live share only: not
--          revoked, before its `expires_at`, the contact still active (opted in), the meet-up not
--          cancelled, and not more than `share_link.expiry_hours_after` (seeded 24) after the
--          meet-up's end. It gives what LG5 shows: the meet-up's title and times, the venue's name,
--          area and point (a public place), the match's first name and verified flag. Only once the
--          member's check-in for that meet-up is alerted or escalated (a missed check-in) does it
--          add the member's verified phone number and their last coarse location, rounded to two
--          decimals (about 1 km); the raw point never leaves the database. Nothing else of the
--          member's, and nothing of their other meet-ups or contacts.
--      meetup_share_viewed(token_hash)  VOLATILE: counts a view of a share the view function would
--          show (first_viewed_at, view_count); a read never writes.
--    Both run as the owner, with a pinned search_path, EXECUTE taken from PUBLIC and granted to
--    the member API only (roles.sql), which calls them without a member set (the page has no login).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the two EXECUTE grants are there.
--   * Every statement is safe to run a second time.

ALTER TABLE meetups               ENABLE ROW LEVEL SECURITY;
ALTER TABLE meetup_rsvps          ENABLE ROW LEVEL SECURITY;
ALTER TABLE meetup_time_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE meetup_feedback       ENABLE ROW LEVEL SECURITY;
ALTER TABLE safety_checkins       ENABLE ROW LEVEL SECURITY;
ALTER TABLE meetup_shares         ENABLE ROW LEVEL SECURITY;
ALTER TABLE safety_escalations    ENABLE ROW LEVEL SECURITY;
ALTER TABLE safety_escalation_updates ENABLE ROW LEVEL SECURITY;

-- A meet-up the member may see. SECURITY DEFINER so the RSVP, conversation and group lookups do
-- not recurse into these policies; STABLE; the caller's member only (never a parameter).
CREATE OR REPLACE FUNCTION meetup_visible(p_meetup uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.meetups m
     WHERE m.id = p_meetup
       AND app_current_user_id() IS NOT NULL
       AND (m.created_by = app_current_user_id()
            OR NOT public.is_blocked_pair(m.created_by, app_current_user_id()))
       AND (m.created_by = app_current_user_id()
            OR EXISTS (SELECT 1 FROM public.meetup_rsvps r
                        WHERE r.meetup_id = m.id AND r.user_id = app_current_user_id())
            OR (m.kind = 'date' AND EXISTS (
                  SELECT 1 FROM public.conversation_participants p
                   WHERE p.conversation_id = m.conversation_id
                     AND p.user_id = app_current_user_id()))
            OR (m.kind = 'group' AND EXISTS (
                  SELECT 1 FROM public.group_members g
                   WHERE g.group_id = m.group_id AND g.user_id = app_current_user_id()
                     AND g.status = 'active'))));
$$;
COMMENT ON FUNCTION meetup_visible(uuid) IS
  'P-0543 (TRX-328): whether the calling member may see the meet-up (creator, RSVP, the date''s conversation, an active member of the group), never across a blocked pair (rule 19). Used by the meet-up policies.';
REVOKE ALL ON FUNCTION meetup_visible(uuid) FROM PUBLIC;

DROP POLICY IF EXISTS meetups_member_read ON meetups;
CREATE POLICY meetups_member_read ON meetups FOR SELECT
  USING (meetup_visible(id));

DROP POLICY IF EXISTS meetup_rsvps_member_read ON meetup_rsvps;
CREATE POLICY meetup_rsvps_member_read ON meetup_rsvps FOR SELECT
  USING (user_id = app_current_user_id()
         OR (meetup_visible(meetup_id)
             AND NOT is_blocked_pair(user_id, app_current_user_id())));

DROP POLICY IF EXISTS meetup_time_proposals_member_read ON meetup_time_proposals;
CREATE POLICY meetup_time_proposals_member_read ON meetup_time_proposals FOR SELECT
  USING (meetup_visible(meetup_id));

DROP POLICY IF EXISTS meetup_feedback_own_read ON meetup_feedback;
CREATE POLICY meetup_feedback_own_read ON meetup_feedback FOR SELECT
  USING (user_id = app_current_user_id());

DROP POLICY IF EXISTS safety_checkins_own_read ON safety_checkins;
CREATE POLICY safety_checkins_own_read ON safety_checkins FOR SELECT
  USING (user_id = app_current_user_id());

DROP POLICY IF EXISTS meetup_shares_own_read ON meetup_shares;
CREATE POLICY meetup_shares_own_read ON meetup_shares FOR SELECT
  USING (user_id = app_current_user_id());

DROP POLICY IF EXISTS safety_escalations_own_read ON safety_escalations;
CREATE POLICY safety_escalations_own_read ON safety_escalations FOR SELECT
  USING (user_id = app_current_user_id());
-- safety_escalation_updates: RLS on and no policy, so app_api reads nothing.

-- 2. LG5 by token ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS meetup_share_view(sha256_hash);
CREATE FUNCTION meetup_share_view(p_token_hash sha256_hash)
RETURNS TABLE (meetup_title text, starts_at timestamptz, ends_at timestamptz,
               venue_name text, venue_area text, venue_longitude double precision,
               venue_latitude double precision, match_first_name text, match_verified boolean,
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
         o.first_name, o.is_verified,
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
  'P-0543 (TRX-328): LG5 for a trusted contact, by token hash. A live share only (not revoked or expired, contact active, meet-up not cancelled, within share_link.expiry_hours_after of its end). The member''s phone and coarse location (two decimals) only once their check-in is alerted or escalated. Read-only.';
REVOKE ALL ON FUNCTION meetup_share_view(sha256_hash) FROM PUBLIC;

DROP FUNCTION IF EXISTS meetup_share_viewed(sha256_hash);
CREATE FUNCTION meetup_share_viewed(p_token_hash sha256_hash) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.meetup_share_view(p_token_hash)) THEN
    RETURN false;
  END IF;
  UPDATE public.meetup_shares
     SET view_count = view_count + 1, first_viewed_at = COALESCE(first_viewed_at, now())
   WHERE token_hash = p_token_hash;
  RETURN true;
END $$;
COMMENT ON FUNCTION meetup_share_viewed(sha256_hash) IS
  'P-0543 (TRX-328): counts one view of a share meetup_share_view() would show (first_viewed_at, view_count); false and no write otherwise.';
REVOKE ALL ON FUNCTION meetup_share_viewed(sha256_hash) FROM PUBLIC;

-- 0382 · P-1431 (TRX-1206; GAP-MOD13-03; coordinator, 1 Jan 2027): the member's coarse location on
-- their own check-in, MOD-13 rule 11.
-- Phase: expand; one function and its grant (roles.sql), nothing else.
--
-- `safety_checkins.last_coarse_location` (baseline) is read by LG5 once the check-in is alerted or
-- escalated, while the share is live (0365), and by A15's audited reveal; `safety.location.purge`
-- clears it 30 days after the meet-up unless held (TRX-513, 1MM-DB-06 §5 row 9), and erasure
-- removes it. Nothing wrote it: the member API reads safety_checkins only (0142).
--
-- set_checkin_coarse_location(p_actor, p_meetup, p_latitude, p_longitude): the member API calls it
-- in the transaction of a check-in answer, a snooze or a help press naming the meet-up, when the
-- app sends a coarse location. It:
--   * takes the 0007 actor guard: p_actor is the transaction's member;
--   * snaps the point here, to the grid MOD-03 uses for a member's area (ST_SnapToGrid, 0.01
--     degrees, about 1 km), so no precise point is ever stored whatever the caller sends;
--   * writes only the actor's own check-in for that meet-up: one value, replaced by the next,
--     never a trail;
--   * refuses a point for a check-in answered `ok` or cancelled (55000), as no alert can follow;
--   * with both coordinates NULL clears the value (the API does so on an `ok` answer);
--   * returns whether a check-in was written (false: the actor has none for that meet-up).
--
--   * Down: DROP FUNCTION set_checkin_coarse_location(uuid, uuid, double precision, double precision).

CREATE OR REPLACE FUNCTION set_checkin_coarse_location(
  p_actor uuid, p_meetup uuid, p_latitude double precision, p_longitude double precision)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  c safety_checkins%ROWTYPE;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  IF (p_latitude IS NULL) <> (p_longitude IS NULL) THEN
    RAISE EXCEPTION 'latitude and longitude go together' USING ERRCODE = '22023';
  END IF;
  IF p_latitude IS NOT NULL
     AND (p_latitude NOT BETWEEN -90 AND 90 OR p_longitude NOT BETWEEN -180 AND 180) THEN
    RAISE EXCEPTION 'not a point' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO c FROM safety_checkins
   WHERE meetup_id = p_meetup AND user_id = p_actor FOR UPDATE;
  IF c.id IS NULL THEN
    RETURN false;
  END IF;
  IF p_latitude IS NULL THEN
    UPDATE safety_checkins SET last_coarse_location = NULL WHERE id = c.id;
    RETURN true;
  END IF;
  IF c.status IN ('ok', 'cancelled') THEN
    RAISE EXCEPTION 'not open' USING ERRCODE = '55000';
  END IF;
  UPDATE safety_checkins
     SET last_coarse_location =
           ST_SnapToGrid(ST_SetSRID(ST_MakePoint(p_longitude, p_latitude), 4326), 0.01)::geography
   WHERE id = c.id;
  RETURN true;
END $$;
COMMENT ON FUNCTION set_checkin_coarse_location(uuid, uuid, double precision, double precision) IS
  'P-1431 (TRX-1206, GAP-MOD13-03, rule 11): the member''s coarse location on their own check-in for a meet-up, snapped to the 0.01-degree grid here; one value, replaced; refused once the check-in is answered ok or cancelled; NULL coordinates clear it. Definer with the 0007 actor guard. Migration 0382.';
REVOKE ALL ON FUNCTION set_checkin_coarse_location(uuid, uuid, double precision, double precision)
  FROM PUBLIC;

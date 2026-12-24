-- Migration 0266 (P-0950, TRX-725; MOD-03, GAP-MOD03-116; coordinator, 24 Dec 2026): the member's
-- home country for the rows written before P-0949. Until P-0949 the location write set
-- profiles.country only, so users.country stayed null for every member, and every snapshot copied
-- from it at creation stayed null too. Each is filled from the member's profiles.country where it
-- is null; a value already set (an admin's rectify, a case's own country) is left alone.
--   users.country                  the member's own (GET /v1/me, discovery, GD2, the A35 scopes)
--   moderation_cases.country       copied from the subject member when a case was opened
--   analytics_events.country       copied from the member when an event was recorded
-- updated_at is left as it was on users and moderation_cases (their set_updated_at triggers are off
-- for these statements only), so no queue reorders and no member looks recently changed.
-- Every table whose triggers are switched off is locked first, in one fixed order, so that the
-- locks the trigger changes take (held until commit) cannot meet a live transaction holding them
-- in the other order and deadlock the deploy (reviewer's record point; coordinator, 24 Dec 2026).

LOCK TABLE users, moderation_cases IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE users DISABLE TRIGGER trg_users_upd;
UPDATE users u
   SET country = p.country
  FROM profiles p
 WHERE p.user_id = u.id AND u.country IS NULL AND p.country IS NOT NULL;
ALTER TABLE users ENABLE TRIGGER trg_users_upd;

ALTER TABLE moderation_cases DISABLE TRIGGER trg_cases_upd;
UPDATE moderation_cases c
   SET country = p.country
  FROM profiles p
 WHERE p.user_id = c.subject_user_id AND c.country IS NULL AND p.country IS NOT NULL;
ALTER TABLE moderation_cases ENABLE TRIGGER trg_cases_upd;

UPDATE analytics_events e
   SET country = p.country
  FROM profiles p
 WHERE p.user_id = e.user_id AND e.country IS NULL AND p.country IS NOT NULL;

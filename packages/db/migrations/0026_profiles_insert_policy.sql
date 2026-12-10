-- MOD-03-API-03b (GAP-MOD03-52, coordinator 9 Dec 2026). The member API login (`app_api`) is
-- subject to row-level security, and `profiles` had only `profiles_read` (SELECT) and
-- `profiles_write` (UPDATE). With no INSERT policy the member API could not create the profile at
-- C4 (TRX-067). A member may insert only their own row; no other policy changes.
-- 0022 to 0025 belong to other open tasks; this file lands after them.

CREATE POLICY profiles_insert ON profiles FOR INSERT
  WITH CHECK (user_id = app_current_user_id());

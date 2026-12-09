-- MOD-01-API-08 (TRX-120). Indexes for the two sorts of the admin list (GET /admin/v1/admins,
-- [ADM A08]): by display name, A to Z, and by creation, newest first (the default). Each leads with
-- the sort column and carries the id that breaks ties, as a keyset list needs (MOD-00 plan
-- behaviour 9). admin_users had no index on either column.
--
-- [ADM A08] also sorts by last sign-in and by status. last_login_at is nullable and status is an
-- enum the list filters on, so neither is a keyset sort: the list offers the status filter and the
-- "no activity for 30 / 60 / 90 days" filter instead (coordinator, 8 Dec 2026, recorded in TRX-120).
--
-- Expand only. admin_users holds the staff, a small table, so the indexes are built in the
-- migration's transaction.

CREATE INDEX idx_admin_users_display_name ON admin_users (display_name, id);
CREATE INDEX idx_admin_users_created ON admin_users (created_at, id);

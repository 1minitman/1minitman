-- MOD-01-API-05d. Indexes for three admin lists that had none to use (GAP-MOD01-21, GAP-MOD01-19 c).
--
-- 1. An admin's sessions, ended ones included (GET /me/sessions; GET /admin-sessions?admin_id=).
--    idx_admin_sessions_live is partial (revoked_at IS NULL) and cannot serve them.
-- 2. Every admin's sessions, newest first, the id breaking ties (GET /admin-sessions).
-- 3. The sign-in log, newest first, the id breaking ties (GET /admin-login-attempts). The table had
--    a BRIN index on created_at only, which cannot return rows in order.
--
-- The first index does not carry the id on purpose. With (admin_id, created_at DESC, id DESC) the
-- planner answered the session check of every request (id = $1 AND admin_id = $2) from it instead
-- of the primary key; the EXPLAIN check of that query caught it. Ties on created_at within one
-- admin are few and are sorted in memory.
--
-- Both tables are small (sessions end within 8 hours; the sign-in log is kept one year), so the
-- indexes are built in the migration's transaction.

CREATE INDEX idx_admin_sessions_admin_created ON admin_sessions (admin_id, created_at DESC);
CREATE INDEX idx_admin_sessions_created ON admin_sessions (created_at DESC, id DESC);
CREATE INDEX idx_admin_login_created ON admin_login_attempts (created_at DESC, id DESC);

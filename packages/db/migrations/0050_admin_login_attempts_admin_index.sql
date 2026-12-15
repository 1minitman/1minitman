-- MOD-01-API-followup-login-attempt-filters (P-0380; TRX-201). GAP-MOD01-64.
--
-- GET /admin-login-attempts gains filters (admin_id, success, step, from/to, network). The one
-- the existing indexes cannot serve is an admin's own attempts over a period, as the console's
-- sign-in log and the admin detail's Activity tab ([ADM A06]) read them: idx_admin_login_created
-- walks everyone's attempts newest first and keeps one admin's, and idx_admin_login_failed_recent
-- holds failures only. 1MM-DB-04 §4.3 named this index for the task that adds the admin filter.
--
-- The key ends with created_at DESC, id DESC, the list's keyset order, so one admin's page is a
-- single index range read with no sort. It also serves the foreign key's ON DELETE SET NULL from
-- admin_users, which until now checked every row of the log when an admin was deleted.
--
-- The sign-in log is kept one year (a few hundred thousand rows at most), small enough to build
-- in the migration's transaction, as migrations 0010, 0014 and 0037 build theirs.

CREATE INDEX IF NOT EXISTS idx_admin_login_admin ON admin_login_attempts (admin_id, created_at DESC, id DESC);

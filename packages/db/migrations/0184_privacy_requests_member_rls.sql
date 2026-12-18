-- 0184 · MOD-16-API-02 (P-0592; TRX-377; GAP-MOD16-29; coordinator 15 Dec 2026): row-level
-- security on privacy_requests for the member API.
--
-- The DPO register (`privacy_requests`) held no row policy, and the blanket grant of roles.sql gave
-- the member API every command on every member's request. The member API's only use is LG6's
-- sensitive-data withdrawal (`PUT /v1/me/privacy/sensitive`, plan rule 10): it reads the member's
-- own open `erase_sensitive` requests and opens one. So, for app_api:
--
--   * SELECT: own rows only (`user_id = app_current_user_id()`), as consent_records and
--     data_export_requests (migrations 0001, 0080).
--   * INSERT: own rows only, of kind `erase_sensitive`, `source` `app`, in the first state (`open`,
--     not handled, not completed, not verified, not rejected, no note or evidence), as
--     data_export_requests' `exports_member_request` keeps its first state.
--   * No UPDATE or DELETE: no policy, and the privileges are taken back in roles.sql, with the
--     INSERT narrowed to the columns the store names (user_id, kind, field, due_at, source).
--
-- The admin API and the worker log in with BYPASSRLS (roles.sql), as for every other table with
-- row security here, so A36 and the jobs are unaffected; the backup login reads every row the same
-- way. The table owner (the migration role) is not subject to the policies (no FORCE), as for the
-- other tables.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the narrowed member grants are there.
--   * No data changes. Safe to run a second time.

ALTER TABLE privacy_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS privacy_requests_member_read ON privacy_requests;
DROP POLICY IF EXISTS privacy_requests_member_open ON privacy_requests;

CREATE POLICY privacy_requests_member_read ON privacy_requests FOR SELECT
  USING (user_id = app_current_user_id());

CREATE POLICY privacy_requests_member_open ON privacy_requests FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND kind = 'erase_sensitive'
              AND source = 'app'
              AND status = 'open'
              AND handled_by IS NULL
              AND completed_at IS NULL
              AND identity_verified_at IS NULL
              AND rejection_reason IS NULL
              AND notes IS NULL
              AND contact_submission_id IS NULL
              AND evidence_media_ids = '{}');

COMMENT ON POLICY privacy_requests_member_read ON privacy_requests IS
  'MOD-16-API-02 (0184, GAP-MOD16-29): a member reads only their own privacy requests.';
COMMENT ON POLICY privacy_requests_member_open ON privacy_requests IS
  'MOD-16-API-02 (0184, GAP-MOD16-29): a member opens only their own erase_sensitive request from the app, in its first state (plan rule 10). No member UPDATE or DELETE.';

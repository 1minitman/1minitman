-- 0197 · MOD-16-API-03 (P-0627; TRX-411; coordinator rulings of 16 Dec 2026, Q1–Q7; TRX-063):
-- the member data export's download, the bounds of its link setting, and the A36 lookup of an
-- export by its privacy request.
-- Phase: expand. One function, one index, one remote_config row changed; no table changes.
--
-- (a) record_export_download(p_user, p_export) records that the member took a download link of
--     their own ready export (`POST /v1/me/export/download-link`, ruling Q1). The member API holds
--     no UPDATE on data_export_requests (migration 0080, roles.sql M1), so the stamp goes through
--     this definer. It locks the row, then:
--       * sets downloaded_at = now() only while it is NULL (the first download); a later download
--         changes nothing and returns the stored time (downloads stay unlimited until expiry);
--       * refuses a row that is past its link (status 'expired', or link_expires_at at or before
--         now()) and a row that is not ready (any other status, or no storage key or link time).
--     The API reads the row first and answers 409/410 itself; these refusals keep the answer the
--     same when the row changes between that read and this call (the purge, a rebuild).
--     Actor guard, stricter than 0007's: the caller must be in a member context naming p_user
--     (`app_current_user_id() = p_user`); no context at all is refused too, as only the member API
--     calls it.
-- (b) export.link_valid_days is bounded to 1–7 days (plan rule 11: "never more than 7 days"; the
--     table CHECK `link_expires_at <= ready_at + interval '7 days'` already refuses more), so A31
--     cannot save a value every ready row would break on; unit `days`. It moves from the `billing`
--     group (0062's `export.%` prefix) to the `privacy` group (0065), with the other MOD-16 keys.
-- (c) idx_exports_privacy_request: A36 links an export to its privacy request and looks it up by
--     that request (`POST /admin/v1/privacy/requests/{id}/export`); the column had no index.
--
-- Refusals of record_export_download()
--   42501 actor mismatch  no member context, or p_user is not the context's member
--   P0002 not found       no export of p_user with that id (another member's id included)
--   55000 expired         HINT 'expired': status 'expired', or link_expires_at <= now()
--   55000 not ready       HINT 'not_ready': any other status but 'ready', or no storage key or
--                         link time
--
-- Run notes
--   * Grant: roles/roles.sql (EXECUTE to app_api only); run `pnpm db:roles` straight after this
--     file. PUBLIC's EXECUTE is revoked here.
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse (b) (as for 0007, 0062 and 0065).
--   * After (b), regenerate packages/db/src/generated/remote-config-keys.ts (`pnpm db:config-keys`).
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- (a) record_export_download()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_export_download(p_user uuid, p_export uuid)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r public.data_export_requests%ROWTYPE;
BEGIN
  -- Actor guard: only the member themselves, in their own member context.
  IF p_user IS NULL OR app_current_user_id() IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM public.data_export_requests
   WHERE id = p_export AND user_id = p_user
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF r.status = 'expired' OR (r.status = 'ready' AND r.link_expires_at <= now()) THEN
    RAISE EXCEPTION 'expired' USING ERRCODE = '55000', HINT = 'expired';
  END IF;
  IF r.status <> 'ready' OR r.storage_key IS NULL OR r.link_expires_at IS NULL THEN
    RAISE EXCEPTION 'not ready' USING ERRCODE = '55000', HINT = 'not_ready';
  END IF;
  IF r.downloaded_at IS NULL THEN
    UPDATE public.data_export_requests SET downloaded_at = now() WHERE id = r.id;
    RETURN now();
  END IF;
  RETURN r.downloaded_at;
END $$;
REVOKE ALL ON FUNCTION record_export_download(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION record_export_download(uuid, uuid) IS
  'POST /v1/me/export/download-link (MOD-16-API-03): records the first download of the member''s own ready export (downloaded_at set once; later downloads change nothing) and returns downloaded_at. Refusals: 42501 actor mismatch (no member context or another member), P0002 not found, 55000 expired (HINT expired) or not ready (HINT not_ready). Migration 0197 (P-0627, TRX-411).';

-- ---------------------------------------------------------------------------------------------
-- (b) export.link_valid_days: 1 to 7 days, in the privacy group
-- ---------------------------------------------------------------------------------------------
UPDATE remote_config SET min_value = 1, max_value = 7, unit = 'days', group_key = 'privacy'
 WHERE key = 'export.link_valid_days';

-- ---------------------------------------------------------------------------------------------
-- (c) The A36 lookup of an export by its privacy request
-- ---------------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_exports_privacy_request
  ON data_export_requests (privacy_request_id);

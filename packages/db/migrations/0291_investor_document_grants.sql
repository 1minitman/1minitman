-- 0291 · MOD-15-API-06 grants (P-0871; TRX-646), as ruled by api-coordinator on 24 Dec 2026.
-- Phase: expand; columns added to an empty table, one config seed, one template, one function.
--
-- [WEB §5.5] item 4 and MOD-15 rule 17: IR staff approve access to an on-request (`gated`)
-- investor document; access is a time-limited signed link sent from the admin, logged. The
-- baseline table `investor_document_grants` (W23 W31 / A29) holds the grant but no link.
--
-- 1. `investor_document_grants` gains:
--      * `token_hash` (sha256_hash, unique, NOT NULL): the link's token, stored only hashed. The
--        table is empty everywhere (nothing wrote it before this task), so NOT NULL needs no fill;
--        a database holding rows refuses this migration, as it should.
--      * `open_count` and `last_opened_at`: every open is counted (Q3: a link may be opened until
--        it expires, and a count shows a forwarded one); `opened_at` stays the first open.
--      * `revoked_by` and `revoke_reason`: who revoked the link and why (a reason is required).
-- 2. `investors.grant_link_days` = 7, 1..30, server-only: how long a grant's link opens the file
--    (Q1; no source gives a value, GAP-MOD15-32).
-- 3. Template W09 "investor document link" (GAP-MOD15-15, Q2): e-mail only, its deep link
--    carrying the token (`/investors/documents/open?token=:token`), the token sealed in
--    `params.token_enc` as W01's and W08's. Its `en` copy is a placeholder, published so the
--    pipeline runs end to end before production; it is not the owner's text, and the API refuses
--    a grant in production until it is replaced (GAP-MOD15-15 stays open and blocks that).
-- 4. `open_investor_grant(hash)`: `POST /public/v1/investor-documents/open` as the member and
--    public API login, which holds nothing on either investor table (0155). `not_found` for a
--    hash no grant holds; `expired` when the grant is revoked or past `link_expires_at` (one
--    answer, so a recipient cannot tell which), or its document is no longer a live, gated
--    document with a ready file; otherwise the open is counted and the file's storage key, type
--    and a file name are returned. SECURITY DEFINER, search_path pinned, EXECUTE revoked from
--    PUBLIC and granted to the member API only (guarded; roles.sql repeats it).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Safe to run a second time.
--   * Down: DROP FUNCTION open_investor_grant(sha256_hash); DELETE the W09 template and its two
--     strings; DELETE FROM remote_config WHERE key = 'investors.grant_link_days'; DROP the five
--     columns and their constraints.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE investor_document_grants
  ADD COLUMN IF NOT EXISTS token_hash sha256_hash NOT NULL,
  ADD COLUMN IF NOT EXISTS open_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_opened_at timestamptz,
  ADD COLUMN IF NOT EXISTS revoked_by uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS revoke_reason text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_investor_grants_token') THEN
    ALTER TABLE investor_document_grants
      ADD CONSTRAINT uq_investor_grants_token UNIQUE (token_hash),
      ADD CONSTRAINT ck_investor_grants_opens CHECK (
        open_count >= 0 AND (open_count = 0) = (opened_at IS NULL)
        AND (open_count = 0) = (last_opened_at IS NULL)),
      ADD CONSTRAINT ck_investor_grants_revoke CHECK (
        (revoked_at IS NULL) = (revoke_reason IS NULL)
        AND (revoke_reason IS NULL OR char_length(btrim(revoke_reason)) BETWEEN 1 AND 500));
  END IF;
END $$;
COMMENT ON COLUMN investor_document_grants.token_hash IS
  'P-0871 (TRX-646): SHA-256 of the link token W09 carries; the token itself is never stored.';
COMMENT ON COLUMN investor_document_grants.open_count IS
  'P-0871: how many times the link opened the file (opened_at the first, last_opened_at the last); more than one may mean a forwarded link.';

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('investors.grant_link_days', '7', 'int',
   'Days an approved investor document grant''s link (W09) opens the file; then it answers expired',
   false, 'TRX-646; P-0871; GAP-MOD15-32 (proposed)', 1, 30, 'days', 'cms')
ON CONFLICT (key) DO NOTHING;

-- 3 ------------------------------------------------------------------------------------------
INSERT INTO notification_templates (code, category_key, channels, trigger_desc, title_key, body_key, deep_link, email_template, throttle_rule, bypass_quiet_hours, required_channels) VALUES
  ('W09', 'account', '{email}', 'Investor document link: IR approved access to an on-request document (W31, [WEB §5.5])', 'w09.title', 'w09.body', '/investors/documents/open?token=:token', 'investor_document_link', 'per grant', false, '{email}')
ON CONFLICT (code) DO NOTHING;

INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('w09.title', 'en', 'Your 1minitman investor document', 'published', false,
   'W09 e-mail subject. PLACEHOLDER (GAP-MOD15-15): not the owner''s text; production refuses grants until it is replaced (P-0871).'),
  ('w09.body', 'en', 'You have been given access to a 1minitman investor document. Open it here: {link}', 'published', true,
   'W09 body: {link} the time-limited document link. PLACEHOLDER (GAP-MOD15-15): not the owner''s text; production refuses grants until it is replaced (P-0871).')
ON CONFLICT (key, locale) DO NOTHING;

-- 4 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION open_investor_grant(p_hash sha256_hash)
RETURNS TABLE (outcome text, storage_key text, mime_type text, file_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_grant investor_document_grants%ROWTYPE;
  v_doc investor_documents%ROWTYPE;
  v_file media_library%ROWTYPE;
BEGIN
  IF p_hash IS NULL THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_grant FROM public.investor_document_grants WHERE token_hash = p_hash FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  SELECT * INTO v_doc FROM public.investor_documents WHERE id = v_grant.document_id;
  SELECT * INTO v_file FROM public.media_library WHERE id = v_doc.file_id;
  IF v_grant.revoked_at IS NOT NULL OR v_grant.link_expires_at <= now()
     OR v_doc.visibility <> 'gated' OR v_doc.status = 'archived'
     OR NOT (v_doc.status = 'published' OR v_doc.live_revision_id IS NOT NULL)
     OR v_file.id IS NULL OR v_file.status <> 'ready' THEN
    RETURN QUERY SELECT 'expired'::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  UPDATE public.investor_document_grants
     SET open_count = open_count + 1, opened_at = coalesce(opened_at, now()), last_opened_at = now()
   WHERE id = v_grant.id;
  RETURN QUERY SELECT 'opened'::text, v_file.storage_key, v_file.mime_type,
                      coalesce(nullif(v_doc.slug, ''), 'investor-document');
END;
$$;
REVOKE ALL ON FUNCTION open_investor_grant(sha256_hash) FROM PUBLIC;
COMMENT ON FUNCTION open_investor_grant(sha256_hash) IS
  'P-0871 (TRX-646, MOD-15 rule 17, [WEB §5.5]): an investor document grant''s W09 link. not_found for an unknown token; expired when revoked, past link_expires_at, or the document is no longer live and gated with a ready file; else the open is counted and the file''s storage key, type and a file name returned. Member API only (the route runs the token pipeline first).';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION open_investor_grant(sha256_hash) TO app_api;
  END IF;
END $$;

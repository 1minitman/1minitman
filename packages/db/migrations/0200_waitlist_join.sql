-- 0200 · MOD-15-API-08 (P-0620; TRX-427; MOD-15 plan §4.1 `POST /public/v1/waitlist` and
-- `/waitlist/confirm`, §4.3 rule 18; [WEB W25], [WEB §5.3]; TRX-021; api-coordinator 16 Dec 2026).
-- Phase: expand. The public waitlist writes through two owner-defined functions: the public API's
-- login (app_api) holds nothing on waitlist_entries (baseline, 0155, roles.sql), and keeps nothing.
--
-- 1. waitlist_join: one entry per identifier and city (`uq_waitlist_identifier_city`), stored
--    `pending` until its confirmation comes back (double opt-in, rule 18). Every input is checked
--    here, as no actor exists on a public path: e-mail only (the phone path is a gap, GAP-MOD15-23),
--    the identifier's hash and sealed value present and bounded, exactly one of a catalogue city or
--    a city name, the country and city known and consistent, the campaign fields as the table's
--    CHECKs. A live city answers `city_live` and stores nothing. A duplicate changes nothing and
--    answers as a new entry does; whether a confirmation e-mail is due stays with the caller, which
--    never shows it. No queue position exists.
-- 2. waitlist_confirm: by the token's hash, `pending` → `confirmed` once (the hash cleared); any
--    other token, used, unknown or for an entry no longer pending, answers the same. A token lives
--    until the unconfirmed purge (7 days, MOD-15 plan §3; coordinator): no key of its own.
-- 3. W01's deep link carries the token, as 0157 did for W03 (the worker fills `:token` from the
--    sealed parameter).
-- 4. `waitlist.consent` (i18n, en): the consent wording, a draft placeholder. The API answers 503 in
--    production until the owner publishes it (owner copy list).
-- 5. Two columns record which consent text was accepted: `consent_text_hash` (the SHA-256 of the
--    text the API read and showed) and `consent_text_version` (as the form sent it, 1 to 40
--    characters, checked in waitlist_join), as newsletter_subscribers keeps them. Older rows
--    (none in production) have none.
--
-- EXECUTE goes to app_api in roles.sql (no role is named here: CI migrates before the roles exist).
--   * Safe on a live database: two nullable columns, new functions, one template row, one string;
--     no table rewrite.
--   * Safe to run a second time: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE, guarded UPDATE, ON CONFLICT DO NOTHING.
--   * Down: drop the two functions and the two columns; W01's deep link back to `/waitlist/confirm`; delete the string.

-- 0 ------------------------------------------------------------------------------------------
-- Which consent text the person accepted (compliance; coordinator 17 Dec 2026), as the newsletter
-- keeps it: the SHA-256 of the text as shown and the version the form sent.
ALTER TABLE waitlist_entries
  ADD COLUMN IF NOT EXISTS consent_text_hash sha256_hash,
  ADD COLUMN IF NOT EXISTS consent_text_version text
    CHECK (char_length(consent_text_version) BETWEEN 1 AND 40);

-- 1 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION waitlist_join(
  p_id                 uuid,
  p_channel            text,
  p_identifier_hash    sha256_hash,
  p_identifier_enc     bytea,
  p_city_id            integer,
  p_city_text          text,
  p_country            text,
  p_locale             app_locale,
  p_marketing_opt_in   boolean,
  p_confirm_token_hash sha256_hash,
  p_campaign_code      text,
  p_ref_code           text,
  p_src                text,
  p_source_page        text,
  p_consent_text_hash  sha256_hash,
  p_consent_text_version text
) RETURNS TABLE (outcome text, entry_id uuid, confirm_due boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_city   cities%ROWTYPE;
  v_text   text := nullif(btrim(p_city_text), '');
  v_new    uuid;
BEGIN
  IF p_id IS NULL OR p_identifier_hash IS NULL OR p_confirm_token_hash IS NULL
     OR p_consent_text_hash IS NULL
     OR p_locale IS NULL OR p_marketing_opt_in IS NULL THEN
    RAISE EXCEPTION 'missing input' USING ERRCODE = '22023';
  END IF;
  IF p_consent_text_version IS NULL OR char_length(p_consent_text_version) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION 'consent text version' USING ERRCODE = '22023';
  END IF;
  IF p_channel IS DISTINCT FROM 'email' THEN
    RAISE EXCEPTION 'e-mail only' USING ERRCODE = '22023';
  END IF;
  IF p_identifier_enc IS NULL OR length(p_identifier_enc) NOT BETWEEN 1 AND 1024 THEN
    RAISE EXCEPTION 'identifier' USING ERRCODE = '22023';
  END IF;
  IF (p_city_id IS NULL) = (v_text IS NULL) THEN
    RAISE EXCEPTION 'one of city id or city name' USING ERRCODE = '22023';
  END IF;
  IF v_text IS NOT NULL AND char_length(v_text) > 60 THEN
    RAISE EXCEPTION 'city name' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM countries c WHERE c.iso2 = p_country) THEN
    RAISE EXCEPTION 'country' USING ERRCODE = '22023';
  END IF;
  IF p_campaign_code IS NOT NULL AND p_campaign_code !~ '^[a-z0-9-]{1,40}$' THEN
    RAISE EXCEPTION 'campaign' USING ERRCODE = '22023';
  END IF;
  IF p_ref_code IS NOT NULL AND char_length(p_ref_code) > 40 THEN
    RAISE EXCEPTION 'ref' USING ERRCODE = '22023';
  END IF;
  IF p_src IS NOT NULL AND p_src NOT IN ('web', 'qr', 'sms', 'email', 'social') THEN
    RAISE EXCEPTION 'src' USING ERRCODE = '22023';
  END IF;
  IF p_source_page IS NOT NULL AND char_length(p_source_page) > 200 THEN
    RAISE EXCEPTION 'source page' USING ERRCODE = '22023';
  END IF;

  IF p_city_id IS NOT NULL THEN
    SELECT * INTO v_city FROM cities c WHERE c.id = p_city_id;
    IF NOT FOUND OR v_city.country::text <> p_country THEN
      RAISE EXCEPTION 'city' USING ERRCODE = '22023';
    END IF;
    -- Rule 18: a live city is joined through the app, not the waitlist.
    IF v_city.market_status = 'live' THEN
      RETURN QUERY SELECT 'city_live'::text, NULL::uuid, false;
      RETURN;
    END IF;
  END IF;

  INSERT INTO waitlist_entries (id, channel, identifier_hash, identifier_enc, city_id, city_text,
                                country, locale, status, consented_at, marketing_opt_in,
                                confirm_token_hash, campaign_code, ref_code, src, source_page,
                                consent_text_hash, consent_text_version)
  VALUES (p_id, 'email', p_identifier_hash, p_identifier_enc, p_city_id, v_text, p_country,
          p_locale, 'pending', now(), p_marketing_opt_in, p_confirm_token_hash, p_campaign_code,
          p_ref_code, p_src, p_source_page, p_consent_text_hash, p_consent_text_version)
  ON CONFLICT (identifier_hash, coalesce(city_id, 0), lower(coalesce(city_text, '')))
    WHERE status <> 'deleted'
  DO NOTHING
  RETURNING id INTO v_new;

  -- A duplicate: nothing changes and the answer is the same; no e-mail is due (W01 is once).
  RETURN QUERY SELECT 'submitted'::text, v_new, v_new IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION waitlist_join(uuid, text, sha256_hash, bytea, integer, text, text, app_locale,
  boolean, sha256_hash, text, text, text, text, sha256_hash, text) FROM PUBLIC;
COMMENT ON FUNCTION waitlist_join(uuid, text, sha256_hash, bytea, integer, text, text, app_locale,
  boolean, sha256_hash, text, text, text, text, sha256_hash, text) IS 'The public waitlist join (rule 18, P-0620, migration 0200): e-mail only, inputs checked; pending until confirmed; a live city answers city_live and stores nothing; a duplicate changes nothing and answers submitted; confirm_due says whether W01 should go (the caller never shows it).';

-- 2 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION waitlist_confirm(p_token_hash sha256_hash) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_token_hash IS NULL THEN
    RETURN false;
  END IF;
  UPDATE waitlist_entries
     SET status = 'confirmed', confirmed_at = now(), confirm_token_hash = NULL
   WHERE confirm_token_hash = p_token_hash AND status = 'pending'
  RETURNING id INTO v_id;
  RETURN v_id IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION waitlist_confirm(sha256_hash) FROM PUBLIC;
COMMENT ON FUNCTION waitlist_confirm(sha256_hash) IS 'The public waitlist confirmation (rule 18, P-0620, migration 0200): pending to confirmed once by the token hash; true only for the call that confirmed (the API answers every call alike).';

-- 3 ------------------------------------------------------------------------------------------
UPDATE notification_templates SET deep_link = '/waitlist/confirm?token=:token'
 WHERE code = 'W01' AND deep_link = '/waitlist/confirm';

-- 4 ------------------------------------------------------------------------------------------
INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('waitlist.consent', 'en',
   'PLACEHOLDER: the waitlist consent wording, to be supplied by the owner.',
   'draft', false,
   'W25 waitlist consent text; a draft placeholder, so production refuses joins until it is published (P-0620)')
ON CONFLICT (key, locale) DO NOTHING;

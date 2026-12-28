-- 0342 · P-1178 (TRX-952; GAP-MOD15-24): the waitlist unsubscribe, as 0192 did for member e-mail
-- (P-0560, P-0612), ruled by api-coordinator on 28 Dec 2026. Phase: expand.
--
-- 1. `waitlist_entries.unsubscribed_at`: when the person left the list. An unsubscribed entry gets
--    no further waitlist mail (W02, W09 beta invites, any mail to the list): `notifications.deliver`
--    suppresses it, the launch run and the admin invite skip it, and the admin export leaves it out
--    unless asked. The status CHECK is unchanged; `email_suppressions` is not written.
-- 2. `waitlist_unsubscribe_tokens`: one row per issued link, as `email_unsubscribe_tokens`: only the
--    SHA-256 of 32 random bytes, one entry each, valid until `expires_at`
--    (`notifications.unsubscribe_token_days`, the member links' setting). No app role writes it:
--    RLS forced with no policy; roles.sql leaves app_worker SELECT and DELETE (its purge) and gives
--    nothing else. Erasing or purging an entry takes its links (ON DELETE CASCADE).
-- 3. `issue_waitlist_unsubscribe_token(entry, token_hash)`: the worker's call when it sends a
--    waitlist e-mail that carries the link (every one but W01, the double opt-in itself). Worker
--    context only; drops the entry's expired links on the way.
-- 4. `waitlist_unsubscribe(token_hash)`: the public route's call. A live link marks its address's
--    live entries unsubscribed once; true only for the call that changed something. Unknown,
--    expired or used links answer false, and the API answers every call the same.
-- 5. A rejoin is a fresh double opt-in (coordinator, 28 Dec 2026). `waitlist_rejoins` holds one
--    pending rejoin per entry: the hash of its new confirmation token and the consent the form sent
--    (text hash and version, marketing choice), not yet applied. Same access as the link table.
--    `waitlist_join`, as 0321 wrote it, with one change: an address whose live entry left the list
--    records a pending rejoin and asks for W01 (`confirm_due`, `entry_id` the entry's), at most once
--    in W01's own per-address window (its template throttle, `once` by address, 86400 s, from 0033);
--    inside the window nothing changes and no W01 is due. The answer is `submitted` in every case.
--    `unsubscribed_at` stays set until the confirmation lands.
-- 6. `waitlist_confirm`, as 0200 wrote it, with one change: a token that is not a pending entry's
--    may be a pending rejoin's (made in the last 7 days, the unconfirmed-entry life of
--    `waitlist.purge`). Confirming it clears `unsubscribed_at` on the address's live entries and
--    records the rejoin's consent then (time, text hash and version, marketing choice); the rejoin
--    row goes. Expired rejoins are removed by `retention.purge`.
-- 7. The waitlist links count under the member links' two limits (`public.unsubscribe.ip`, then
--    `public.unsubscribe.token`); their `applies_to` names the new routes.
--
-- EXECUTE goes to app_worker and app_api in roles.sql (no role is named here: CI migrates before
-- the roles exist).
--   * Safe on a live database: one nullable column, two new tables, new or replaced functions; no
--     table rewrite.
--   * Safe to run a second time: IF NOT EXISTS, CREATE OR REPLACE and a guarded UPDATE.
--   * Down: restore 0321's waitlist_join, 0200's waitlist_confirm and the two applies_to; drop the
--     two new functions, the two tables and the column.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS unsubscribed_at timestamptz;
COMMENT ON COLUMN waitlist_entries.unsubscribed_at IS
  'P-1178 (TRX-952): when the person left the list by the link in a waitlist e-mail; no further waitlist mail while set. Cleared only when a rejoin is confirmed (waitlist_rejoins, W01).';

-- 2 ------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS waitlist_unsubscribe_tokens (
  token_hash  sha256_hash PRIMARY KEY,
  entry_id    uuid NOT NULL REFERENCES waitlist_entries(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idx_waitlist_unsubscribe_tokens_entry
  ON waitlist_unsubscribe_tokens (entry_id, expires_at);
COMMENT ON TABLE waitlist_unsubscribe_tokens IS
  'P-1178 waitlist e-mail unsubscribe links: SHA-256 of the token only, one waitlist entry each, valid until expires_at. Reached only through issue_waitlist_unsubscribe_token and waitlist_unsubscribe. PII: none.';
ALTER TABLE waitlist_unsubscribe_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE waitlist_unsubscribe_tokens FORCE ROW LEVEL SECURITY;

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION issue_waitlist_unsubscribe_token(p_entry uuid, p_token_hash sha256_hash)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_days int;
  v_expires timestamptz;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'worker context required' USING ERRCODE = '42501';
  END IF;
  IF p_entry IS NULL OR p_token_hash IS NULL THEN
    RAISE EXCEPTION 'missing input' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM waitlist_entries e WHERE e.id = p_entry AND e.status <> 'deleted') THEN
    RAISE EXCEPTION 'unknown entry' USING ERRCODE = '22023';
  END IF;
  SELECT r.value::int INTO v_days FROM remote_config r WHERE r.key = 'notifications.unsubscribe_token_days';
  v_expires := now() + make_interval(days => coalesce(v_days, 60));
  DELETE FROM waitlist_unsubscribe_tokens WHERE entry_id = p_entry AND expires_at <= now();
  INSERT INTO waitlist_unsubscribe_tokens (token_hash, entry_id, expires_at)
  VALUES (p_token_hash, p_entry, v_expires);
  RETURN v_expires;
END;
$$;
REVOKE ALL ON FUNCTION issue_waitlist_unsubscribe_token(uuid, sha256_hash) FROM PUBLIC;
COMMENT ON FUNCTION issue_waitlist_unsubscribe_token(uuid, sha256_hash) IS
  'P-1178 (TRX-952, migration 0342): the worker stores the hash of a waitlist e-mail''s unsubscribe link for its entry; worker context only; expired links of the entry dropped.';

-- 4 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION waitlist_unsubscribe(p_token_hash sha256_hash) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_changed int;
BEGIN
  IF p_token_hash IS NULL THEN
    RETURN false;
  END IF;
  -- The address's live entries (0321 keeps one; older duplicates leave too).
  UPDATE waitlist_entries w
     SET unsubscribed_at = now()
    FROM waitlist_unsubscribe_tokens t
    JOIN waitlist_entries e ON e.id = t.entry_id
   WHERE t.token_hash = p_token_hash AND t.expires_at > now()
     AND w.identifier_hash = e.identifier_hash
     AND w.status <> 'deleted' AND w.unsubscribed_at IS NULL;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  RETURN v_changed > 0;
END;
$$;
REVOKE ALL ON FUNCTION waitlist_unsubscribe(sha256_hash) FROM PUBLIC;
COMMENT ON FUNCTION waitlist_unsubscribe(sha256_hash) IS
  'P-1178 (TRX-952, migration 0342): a live waitlist unsubscribe link marks its address''s live entries unsubscribed; true only for the call that changed something (the API answers every call alike).';

-- 5 ------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS waitlist_rejoins (
  entry_id             uuid PRIMARY KEY REFERENCES waitlist_entries(id) ON DELETE CASCADE,
  token_hash           sha256_hash NOT NULL UNIQUE,
  marketing_opt_in     boolean NOT NULL,
  consent_text_hash    sha256_hash NOT NULL,
  consent_text_version text NOT NULL CHECK (char_length(consent_text_version) BETWEEN 1 AND 40),
  created_at           timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE waitlist_rejoins IS
  'P-1178 a pending rejoin of a waitlist entry that left the list: the SHA-256 of its new W01 token and the consent sent, applied only when confirmed (waitlist_confirm). Reached only through waitlist_join and waitlist_confirm. PII: none.';
ALTER TABLE waitlist_rejoins ENABLE ROW LEVEL SECURITY;
ALTER TABLE waitlist_rejoins FORCE ROW LEVEL SECURITY;

-- waitlist_join, as 0321 wrote it, with one change (P-1178): an address whose live entry left the
-- list asks for a fresh double opt-in (a pending rejoin and W01, once in W01's window); the answer
-- is unchanged.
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
  v_left   uuid;
  v_window int;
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

  -- P-1051 (TRX-827): one live entry per address, whatever the city. W01 goes once per address.
  PERFORM pg_advisory_xact_lock(hashtextextended(encode(p_identifier_hash, 'hex'), 1051));
  IF EXISTS (SELECT 1 FROM waitlist_entries w
              WHERE w.identifier_hash = p_identifier_hash AND w.status <> 'deleted') THEN
    -- P-1178 (TRX-952): an address that left the list asks for a fresh double opt-in: a pending
    -- rejoin and W01, at most once in W01's per-address window. Nothing is applied until it is
    -- confirmed, and the answer is the same either way.
    SELECT w.id INTO v_left FROM waitlist_entries w
     WHERE w.identifier_hash = p_identifier_hash AND w.status <> 'deleted'
       AND w.unsubscribed_at IS NOT NULL
     ORDER BY w.id DESC LIMIT 1;
    IF v_left IS NOT NULL THEN
      SELECT coalesce((t.throttle ->> 'window_seconds')::int, 86400) INTO v_window
        FROM notification_templates t WHERE t.code = 'W01';
      IF NOT EXISTS (SELECT 1 FROM waitlist_rejoins r
                      WHERE r.entry_id = v_left
                        AND r.created_at > now() - make_interval(secs => coalesce(v_window, 86400))) THEN
        INSERT INTO waitlist_rejoins (entry_id, token_hash, marketing_opt_in, consent_text_hash,
                                      consent_text_version)
        VALUES (v_left, p_confirm_token_hash, p_marketing_opt_in, p_consent_text_hash,
                p_consent_text_version)
        -- By constraint: `entry_id` is also this function's output column (42702 otherwise).
        ON CONFLICT ON CONSTRAINT waitlist_rejoins_pkey DO UPDATE
          SET token_hash = EXCLUDED.token_hash, marketing_opt_in = EXCLUDED.marketing_opt_in,
              consent_text_hash = EXCLUDED.consent_text_hash,
              consent_text_version = EXCLUDED.consent_text_version, created_at = now();
        RETURN QUERY SELECT 'submitted'::text, v_left, true;
        RETURN;
      END IF;
    END IF;
    RETURN QUERY SELECT 'submitted'::text, NULL::uuid, false;
    RETURN;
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
  boolean, sha256_hash, text, text, text, text, sha256_hash, text) IS 'The public waitlist join (rule 18, P-0620, migration 0200; P-1051, 0321; P-1178, 0342): e-mail only, inputs checked; pending until confirmed; a live city answers city_live and stores nothing; an address with a live entry (any city) changes nothing and answers submitted, except that an entry which left the list gets a pending rejoin and W01 (once in W01''s per-address window), applied only when confirmed; confirm_due says whether W01 should go and entry_id for which entry (the caller never shows either).';

-- 6 ------------------------------------------------------------------------------------------
-- waitlist_confirm, as 0200 wrote it, with one change (P-1178): a pending rejoin's token, made in
-- the last 7 days, confirms the rejoin: the address's live entries are back on the list with the
-- rejoin's consent recorded now.
CREATE OR REPLACE FUNCTION waitlist_confirm(p_token_hash sha256_hash) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id     uuid;
  v_rejoin waitlist_rejoins%ROWTYPE;
BEGIN
  IF p_token_hash IS NULL THEN
    RETURN false;
  END IF;
  UPDATE waitlist_entries
     SET status = 'confirmed', confirmed_at = now(), confirm_token_hash = NULL
   WHERE confirm_token_hash = p_token_hash AND status = 'pending'
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    RETURN true;
  END IF;

  DELETE FROM waitlist_rejoins r
   WHERE r.token_hash = p_token_hash AND r.created_at > now() - interval '7 days'
  RETURNING * INTO v_rejoin;
  IF v_rejoin.entry_id IS NULL THEN
    RETURN false;
  END IF;
  UPDATE waitlist_entries w
     SET unsubscribed_at = NULL, consented_at = now(), marketing_opt_in = v_rejoin.marketing_opt_in,
         consent_text_hash = v_rejoin.consent_text_hash,
         consent_text_version = v_rejoin.consent_text_version
   WHERE w.identifier_hash = (SELECT e.identifier_hash FROM waitlist_entries e
                               WHERE e.id = v_rejoin.entry_id)
     AND w.status <> 'deleted' AND w.unsubscribed_at IS NOT NULL;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION waitlist_confirm(sha256_hash) FROM PUBLIC;
COMMENT ON FUNCTION waitlist_confirm(sha256_hash) IS 'The public waitlist confirmation (rule 18, P-0620, migration 0200; P-1178, 0342): pending to confirmed once by the token hash; or a pending rejoin (7 days) back on the list with its consent recorded then. True only for the call that changed something (the API answers every call alike).';

-- 7 ------------------------------------------------------------------------------------------
UPDATE rate_limit_policies
   SET applies_to = applies_to || ', POST /public/v1/waitlist/unsubscribe'
 WHERE key = 'public.unsubscribe.token' AND applies_to NOT LIKE '%/waitlist/unsubscribe%';
UPDATE rate_limit_policies
   SET applies_to = applies_to || ', GET and POST /public/v1/waitlist/unsubscribe'
 WHERE key = 'public.unsubscribe.ip' AND applies_to NOT LIKE '%/waitlist/unsubscribe%';

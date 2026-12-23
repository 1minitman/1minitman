-- 0261 · MOD-15-API-09 part b (P-0913; TRX-688), as ruled by api-coordinator on 23 Dec 2026.
-- Phase: expand; one config seed, one CHECK relaxed, one deep link, two functions.
--
-- 1. `stories.confirm_token_days` = 7: how long the W08 link each partner of a story gets may
--    confirm or decline it ([WEB §3.12]: story confirm links expire after 7 days).
-- 2. `story_consents`: a partner may decline a story they never confirmed. The baseline CHECK
--    `withdrawn_at IS NULL OR confirmed_at IS NOT NULL` would have made a decline record a
--    confirmation that never happened (coordinator, Q5). It is replaced by
--    `ck_story_consents_withdrawn`: a withdrawal after a confirmation is not earlier than it;
--    a withdrawal with no confirmation (a decline) stands alone.
-- 3. W08's deep link carries the token, as 0200 did for W01: the worker fills `:token` from the
--    outbox row's sealed `token_enc`.
-- 4. `submit_story(...)`: `POST /public/v1/stories/submissions` ([WEB W27]) as the member and
--    public API login, which holds nothing on `story_consents` (0155). In one call: the
--    submission (`contact_submissions`, kind `story`, reference `W-n`) and one consent row per
--    partner, each unconfirmed and holding its own confirm token's hash: both partners get W08
--    (review of #895, H1: it also proves the sender owns the first address). While either address
--    already has a pending link (unconfirmed, not withdrawn, not expired), nothing is written and
--    the answer is `suppressed`: the route answers as for any share and sends nothing (H2), so a
--    public form cannot be used to mail one address again and again, nor tell whether an address
--    is in a story.
-- 5. `story_partner_token(hash, action)`: `POST /public/v1/stories/confirm`. `not_found` for a hash
--    no row holds; `expired` when the row is older than `stories.confirm_token_days` and was never
--    confirmed; `confirm` sets `confirmed_at` (once: a second confirm is `not_found`); `withdraw`
--    sets `withdrawn_at` and clears the hash, leaving `confirmed_at` as it was: null for a decline
--    (Q5: never record a confirmation that did not happen). A confirmed partner's link stays good
--    for withdrawing (DN-18: either partner may withdraw), and does not expire for that.
--    `stories` rows are never touched here: the editor links a story in `/cms/stories`.
-- Both functions: SECURITY DEFINER, search_path pinned, malformed input refused whole (22023),
-- EXECUTE revoked from PUBLIC and granted to the member API only (guarded; roles.sql repeats it).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Safe to run a second time.
--   * Down: DROP FUNCTION story_partner_token(sha256_hash, text); DROP FUNCTION submit_story(uuid,
--     uuid, uuid, jsonb, bytea, bytea, sha256_hash, sha256_hash, sha256_hash, sha256_hash, cidr,
--     bytea);
--     W08's deep link back to `/stories/confirm`; DROP CONSTRAINT ck_story_consents_withdrawn and
--     re-add `CHECK (withdrawn_at IS NULL OR confirmed_at IS NOT NULL)` (only once no decline is
--     stored); DELETE FROM remote_config WHERE key = 'stories.confirm_token_days'.

-- 1 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('stories.confirm_token_days', '7', 'int',
   'Days the story confirm link (W08) sent to each partner of a story may confirm or decline it',
   false, 'TRX-688; P-0913; [WEB §3.12]', 1, 30, 'days', 'forms')
ON CONFLICT (key) DO NOTHING;

-- 2 ------------------------------------------------------------------------------------------
-- Was (0001_baseline_v3_4.sql, unnamed):  CHECK (withdrawn_at IS NULL OR confirmed_at IS NOT NULL)
-- Now:  CONSTRAINT ck_story_consents_withdrawn
--         CHECK (withdrawn_at IS NULL OR confirmed_at IS NULL OR withdrawn_at >= confirmed_at)
DO $$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.story_consents'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) = 'CHECK (((withdrawn_at IS NULL) OR (confirmed_at IS NOT NULL)))'
  LOOP
    EXECUTE format('ALTER TABLE public.story_consents DROP CONSTRAINT %I', v_name);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.story_consents'::regclass
                    AND conname = 'ck_story_consents_withdrawn') THEN
    ALTER TABLE public.story_consents ADD CONSTRAINT ck_story_consents_withdrawn
      CHECK (withdrawn_at IS NULL OR confirmed_at IS NULL OR withdrawn_at >= confirmed_at);
  END IF;
END $$;
COMMENT ON COLUMN story_consents.withdrawn_at IS
  'When the partner withdrew (after confirming) or declined (never confirmed: confirmed_at stays null). P-0913, migration 0261.';

-- 3 ------------------------------------------------------------------------------------------
UPDATE notification_templates SET deep_link = '/stories/confirm?token=:token'
 WHERE code = 'W08' AND deep_link = '/stories/confirm';

-- 4 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION submit_story(
  p_id uuid, p_partner1_id uuid, p_partner2_id uuid, p_input jsonb,
  p_partner1_email_enc bytea, p_partner2_email_enc bytea,
  p_partner1_email_hash sha256_hash, p_partner2_email_hash sha256_hash,
  p_partner1_token_hash sha256_hash, p_partner2_token_hash sha256_hash,
  p_ip_prefix cidr, p_payload_enc bytea)
RETURNS TABLE (outcome text, reference text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_reference text;
BEGIN
  IF p_id IS NULL OR p_partner1_id IS NULL OR p_partner2_id IS NULL OR p_input IS NULL
     OR p_partner1_email_enc IS NULL OR p_partner2_email_enc IS NULL
     OR p_partner1_email_hash IS NULL OR p_partner2_email_hash IS NULL
     OR p_partner1_token_hash IS NULL OR p_partner2_token_hash IS NULL
     OR p_partner1_email_hash = p_partner2_email_hash
     OR p_partner1_token_hash = p_partner2_token_hash
     OR p_id IN (p_partner1_id, p_partner2_id) OR p_partner1_id = p_partner2_id
     OR jsonb_typeof(p_input) <> 'object'
     OR jsonb_typeof(p_input -> 'partner1_name') <> 'string'
     OR jsonb_typeof(p_input -> 'partner1_email') <> 'string'
     OR jsonb_typeof(p_input -> 'partner2_name') <> 'string'
     OR jsonb_typeof(p_input -> 'how_you_met') <> 'string'
     OR jsonb_typeof(p_input -> 'locale') <> 'string' THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;

  -- H2: an address with a pending link gets no second one; nothing is written.
  IF EXISTS (SELECT 1 FROM public.story_consents c
              WHERE c.email_hash IN (p_partner1_email_hash, p_partner2_email_hash)
                AND c.confirm_token_hash IS NOT NULL AND c.confirmed_at IS NULL
                AND c.withdrawn_at IS NULL
                AND c.created_at > now() - make_interval(days => config_int('stories.confirm_token_days', 7))) THEN
    RETURN QUERY SELECT 'suppressed'::text, NULL::text;
    RETURN;
  END IF;

  INSERT INTO public.contact_submissions
    (id, kind, name, email, message, payload_enc, source_page, locale, ip_prefix, retention_until)
  VALUES
    (p_id, 'story', p_input ->> 'partner1_name', lower(btrim(p_input ->> 'partner1_email')),
     p_input ->> 'how_you_met', p_payload_enc, '/stories/share', (p_input ->> 'locale')::app_locale,
     p_ip_prefix, now() + make_interval(months => config_int('contact.retention_months', 24)))
  RETURNING contact_submissions.reference INTO v_reference;

  INSERT INTO public.story_consents
    (id, submission_id, partner_no, first_name, email_enc, email_hash, confirm_token_hash)
  VALUES
    (p_partner1_id, p_id, 1, p_input ->> 'partner1_name', p_partner1_email_enc,
     p_partner1_email_hash, p_partner1_token_hash),
    (p_partner2_id, p_id, 2, p_input ->> 'partner2_name', p_partner2_email_enc,
     p_partner2_email_hash, p_partner2_token_hash);

  RETURN QUERY SELECT 'submitted'::text, v_reference;
END;
$$;
REVOKE ALL ON FUNCTION submit_story(uuid, uuid, uuid, jsonb, bytea, bytea, sha256_hash, sha256_hash,
  sha256_hash, sha256_hash, cidr, bytea) FROM PUBLIC;
COMMENT ON FUNCTION submit_story(uuid, uuid, uuid, jsonb, bytea, bytea, sha256_hash, sha256_hash,
  sha256_hash, sha256_hash, cidr, bytea) IS
  'P-0913 (TRX-688, [WEB W27]; review of #895): a website story share. suppressed, writing nothing, while either address already has a pending W08 link (unconfirmed, not withdrawn, not expired); else writes the contact_submissions row (kind story, W-n) and two story_consents rows, each unconfirmed and holding its partner''s W08 token hash. Addresses arrive sealed and hashed; the two must differ. Member API only (the route runs the public form pipeline first).';

-- 5 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION story_partner_token(p_hash sha256_hash, p_action text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_row story_consents%ROWTYPE;
BEGIN
  IF p_hash IS NULL OR p_action IS NULL OR p_action NOT IN ('confirm', 'withdraw') THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_row FROM public.story_consents WHERE confirm_token_hash = p_hash FOR UPDATE;
  IF NOT FOUND OR v_row.withdrawn_at IS NOT NULL THEN
    RETURN 'not_found';
  END IF;
  IF v_row.confirmed_at IS NULL
     AND v_row.created_at <= now() - make_interval(days => config_int('stories.confirm_token_days', 7)) THEN
    RETURN 'expired';
  END IF;
  IF p_action = 'confirm' THEN
    IF v_row.confirmed_at IS NOT NULL THEN
      RETURN 'not_found';
    END IF;
    UPDATE public.story_consents SET confirmed_at = now() WHERE id = v_row.id;
    RETURN 'confirmed';
  END IF;
  UPDATE public.story_consents SET withdrawn_at = now(), confirm_token_hash = NULL
   WHERE id = v_row.id;
  RETURN 'withdrawn';
END;
$$;
REVOKE ALL ON FUNCTION story_partner_token(sha256_hash, text) FROM PUBLIC;
COMMENT ON FUNCTION story_partner_token(sha256_hash, text) IS
  'P-0913 (TRX-688, [WEB §3.12], DN-18): a story partner''s W08 link. not_found for an unknown, withdrawn or already-confirmed (on confirm) token; expired when never confirmed and older than stories.confirm_token_days; confirm sets confirmed_at; withdraw sets withdrawn_at and clears the token, leaving confirmed_at null for a decline.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION submit_story(uuid, uuid, uuid, jsonb, bytea, bytea, sha256_hash,
      sha256_hash, sha256_hash, sha256_hash, cidr, bytea) TO app_api;
    GRANT EXECUTE ON FUNCTION story_partner_token(sha256_hash, text) TO app_api;
  END IF;
END $$;

-- 0321 · P-1051 (TRX-827): code checks capped per address, calls per member, each website form on
-- its own besides the shared cap, story partner mails per sender, and one waitlist entry per address.
--
-- From the P-1047 abuse-controls survey, low rows (coordinator's plan, 25 Dec 2026; values
-- admin-managed, tunable in A35):
--   * otp.verify.ip: code checks from one address (password reset, e-mail sign-up, phone sign-in,
--     new device), counted on every request beside the per-code and per-destination counts.
--   * calls.user: call starts per member, wired on POST /v1/conversations/{id}/calls.
--   * stories.partner_mail: story shares from one address a day; each share mails both partners.
--   * public.forms.<form>: each website form's own cap per address; `public.forms` stays the
--     overall cap and both apply.
--   * fail_closed on the caps of paid sends added here (calls, story partner mails, the forms that
--     mail the address typed in them).
--   * sms.country and sms.global also count phone sign-in codes and trusted-contact messages (the
--     API side); their descriptions say so. The allow-list `sms.allowed_countries` (0307) now
--     covers those sends too; no new key.
--   * waitlist_join: one live entry per address. A second join, for any city, changes nothing and
--     queues no second W01 (answer unchanged: `submitted`).
--   * raise_sms_cap_alert(): when sms.country or sms.global is reached, an ops notice to the
--     admins who hold `jobs.read` (as `job.failed`), once per cap, subject and window start. The
--     member API holds nothing on admin_notifications, so it goes through this definer; EXECUTE to
--     app_api is in roles.sql.
--
--   * Data, one function body and one new function; safe on a live database and to run a second
--     time (ON CONFLICT DO NOTHING, guarded UPDATEs, CREATE OR REPLACE with the same signature,
--     owner and grants).
--   * No remote_config key: nothing to regenerate.
--   * Down: delete the nine policies; restore the two descriptions; restore 0200's waitlist_join;
--     drop raise_sms_cap_alert(text, text, timestamptz).

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('otp.verify.ip', 'ip', 50, 900, NULL,
   'POST /v1/auth/password/reset/verify, /v1/auth/email/verify, /v1/auth/phone/verify, /v1/auth/device/verify',
   'One-time code checks from one address in 15 minutes, every flow together (TRX-827); as login.ip counts sign-ins'),
  ('calls.user', 'account', 20, 3600, NULL, 'POST /v1/conversations/{id}/calls',
   'Call starts a member may make an hour (TRX-827). Each start rings the other member and opens a paid call room'),
  ('stories.partner_mail', 'ip', 3, 86400, NULL, 'POST /public/v1/stories/submissions',
   'Story shares from one address a day (TRX-827); each share mails both partners (W08)'),
  ('public.forms.contact', 'ip', 6, 3600, NULL, 'POST /public/v1/contact, /public/v1/uploads (contact_attachment)',
   'Contact messages and their attachments from one address an hour (TRX-827); public.forms still applies'),
  ('public.forms.investor_contact', 'ip', 3, 3600, NULL, 'POST /public/v1/investor-contact',
   'Investor messages from one address an hour (TRX-827); public.forms still applies'),
  ('public.forms.careers_apply', 'ip', 4, 3600, NULL, 'POST /public/v1/careers/{id}/apply, /public/v1/uploads (cv)',
   'Job applications and their CVs from one address an hour (TRX-827); public.forms still applies'),
  ('public.forms.story_submission', 'ip', 3, 3600, NULL, 'POST /public/v1/stories/submissions',
   'Story shares from one address an hour (TRX-827); public.forms and stories.partner_mail still apply'),
  ('public.forms.newsletter', 'ip', 3, 3600, NULL, 'POST /public/v1/newsletter',
   'Newsletter sign-ups from one address an hour (TRX-827); public.forms still applies'),
  ('public.forms.waitlist', 'ip', 3, 3600, NULL, 'POST /public/v1/waitlist',
   'Waitlist joins from one address an hour (TRX-827); public.forms still applies')
ON CONFLICT (key) DO NOTHING;

UPDATE rate_limit_policies SET fail_closed = true
 WHERE key IN ('calls.user', 'stories.partner_mail', 'public.forms.contact',
               'public.forms.investor_contact', 'public.forms.careers_apply',
               'public.forms.story_submission', 'public.forms.newsletter', 'public.forms.waitlist')
   AND NOT fail_closed;

UPDATE rate_limit_policies
   SET applies_to = 'POST /v1/verification/phone/start, /v1/auth/phone/start, /v1/me/trusted-contacts',
       description = 'Codes and messages sent by SMS, WhatsApp or voice to numbers of one country a day: Black Badge phone codes, phone sign-in codes, trusted-contact opt-ins (TRX-825, TRX-827)'
 WHERE key = 'sms.country' AND applies_to = 'POST /v1/verification/phone/start';
UPDATE rate_limit_policies
   SET applies_to = 'POST /v1/verification/phone/start, /v1/auth/phone/start, /v1/me/trusted-contacts',
       description = 'Codes and messages sent by SMS, WhatsApp or voice a day, in total: Black Badge phone codes, phone sign-in codes, trusted-contact opt-ins (TRX-825, TRX-827). A shared ceiling: reaching it stops these sends for everyone until the window passes'
 WHERE key = 'sms.global' AND applies_to = 'POST /v1/verification/phone/start';

-- waitlist_join, as 0200 wrote it, with one change: an address that already has a live entry (any
-- city, any status but deleted) changes nothing, and no W01 is due. The address is locked for the
-- transaction, so two joins at once cannot both insert.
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

  -- P-1051 (TRX-827): one live entry per address, whatever the city. W01 goes once per address.
  PERFORM pg_advisory_xact_lock(hashtextextended(encode(p_identifier_hash, 'hex'), 1051));
  IF EXISTS (SELECT 1 FROM waitlist_entries w
              WHERE w.identifier_hash = p_identifier_hash AND w.status <> 'deleted') THEN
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
  boolean, sha256_hash, text, text, text, text, sha256_hash, text) IS 'The public waitlist join (rule 18, P-0620, migration 0200; P-1051, 0321): e-mail only, inputs checked; pending until confirmed; a live city answers city_live and stores nothing; an address with a live entry (any city) changes nothing and answers submitted; confirm_due says whether W01 should go (the caller never shows it).';

-- The ops notice when a paid-text cap is reached (coordinator, 26 Dec 2026): the member's answer is
-- unchanged; the admins who watch jobs (`jobs.read`, as `job.failed`) see that SMS, WhatsApp or
-- voice sends are being refused. One per cap, subject (a country, or `all`) and window start: the
-- dedupe key makes every later call in the window a no-op. Returns the notices written.
CREATE OR REPLACE FUNCTION raise_sms_cap_alert(p_policy text, p_subject text, p_window_start timestamptz)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_written integer;
BEGIN
  IF p_policy IS NULL OR p_policy NOT IN ('sms.country', 'sms.global') THEN
    RAISE EXCEPTION 'policy' USING ERRCODE = '22023';
  END IF;
  IF p_subject IS NULL
     OR (p_policy = 'sms.country' AND p_subject !~ '^[A-Z]{2}$')
     OR (p_policy = 'sms.global' AND p_subject <> 'all') THEN
    RAISE EXCEPTION 'subject' USING ERRCODE = '22023';
  END IF;
  IF p_window_start IS NULL THEN
    RAISE EXCEPTION 'window' USING ERRCODE = '22023';
  END IF;
  INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
  SELECT DISTINCT u.id, 'ops.sms_cap_reached', 1,
         'SMS cap reached: ' || p_policy || ' ' || p_subject, '/platform/rate-limits',
         'ops.sms_cap_reached:' || p_policy || ':' || p_subject || ':'
           || extract(epoch FROM p_window_start)::bigint::text
    FROM admin_users u
    JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                            AND (ur.expires_at IS NULL OR ur.expires_at > now())
    JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
    JOIN admin_role_permissions rp ON rp.role_id = r.id AND rp.permission_key = 'jobs.read'
   WHERE u.status = 'active'
  ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
  GET DIAGNOSTICS v_written = ROW_COUNT;
  RETURN v_written;
END $$;
REVOKE ALL ON FUNCTION raise_sms_cap_alert(text, text, timestamptz) FROM PUBLIC;
COMMENT ON FUNCTION raise_sms_cap_alert(text, text, timestamptz) IS 'P-1051 (TRX-827, migration 0321): an ops notice (ops.sms_cap_reached) to every active jobs.read holder when sms.country or sms.global is reached; once per cap, subject and window start. Returns the notices written.';

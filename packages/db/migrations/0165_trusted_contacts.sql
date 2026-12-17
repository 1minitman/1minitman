-- 0165 · MOD-13-API-05 (P-0568; TRX-353; MOD-13 plan §4.1, §4.3 rules 13–15; api-coordinator
-- 15 Dec 2026). Phase: expand.
-- Trusted contacts: the member's add and remove as definers with the 0007 actor guard (0080's
-- member policies stay the read path). The phone number stays in the baseline's plain `e164`
-- column (coordinator, 15 Dec 2026): its encryption at rest is the database's; it is never logged,
-- read only by the member's own routes and the worker, and no admin route returns it whole.
--
-- 1. add_trusted_contact() (rules 13, 14): at most `trusted_contacts.max` live contacts (database
--    ceiling 3, `trg_trusted_max`) and no live duplicate number (`uq_trusted_phone`), both 55000;
--    never the member's own number (22023). The contact starts `waiting_opt_in` with
--    `opt_in_sent_at`, and exactly one outbound `opt_in_request` row is queued in
--    `trusted_contact_messages` in the same transaction; this function sends nothing (the sender
--    job, MOD-13-WRK-03, does; the four texts are MOD-11's once approved, TRX-059).
-- 2. remove_trusted_contact() (TRX-037; rule 15's revocation): the member's own live contact is
--    `removed` with `removed_at`, and its live share links are revoked. Safe to repeat; another
--    member's contact is not found.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grants are there.
--   * Every statement is safe to run a second time.

CREATE OR REPLACE FUNCTION add_trusted_contact(p_actor uuid, p_name text, p_phone e164,
                                               p_channel otp_channel_t, p_relationship text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  IF p_name IS NULL OR p_phone IS NULL OR p_channel IS NULL OR p_channel NOT IN ('sms', 'whatsapp') THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  -- Never the member's own number (any number they hold or held).
  IF EXISTS (SELECT 1 FROM phone_numbers n WHERE n.user_id = p_actor AND n.e164 = p_phone) THEN
    RAISE EXCEPTION 'own number' USING ERRCODE = '22023';
  END IF;
  -- The member's contacts are counted under a lock on the member's own row, so two adds at once
  -- cannot both pass the cap (the deferred trg_trusted_max is the last line).
  PERFORM 1 FROM users WHERE id = p_actor FOR UPDATE;
  IF (SELECT count(*) FROM trusted_contacts t WHERE t.user_id = p_actor AND t.removed_at IS NULL)
     >= least(config_int('trusted_contacts.max', 3), 3) THEN
    RAISE EXCEPTION 'contact limit' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM trusted_contacts t
              WHERE t.user_id = p_actor AND t.phone = p_phone AND t.removed_at IS NULL) THEN
    RAISE EXCEPTION 'duplicate contact' USING ERRCODE = '55000';
  END IF;
  INSERT INTO trusted_contacts (user_id, name, phone, channel, relationship, status, opt_in_sent_at)
  VALUES (p_actor, p_name, p_phone, p_channel, p_relationship, 'waiting_opt_in', now())
  RETURNING id INTO v_id;
  -- Rule 14: exactly one opt-in message, queued for the sender job.
  INSERT INTO trusted_contact_messages (trusted_contact_id, direction, kind, channel)
  VALUES (v_id, 'outbound', 'opt_in_request', p_channel::text::notif_channel_t);
  RETURN v_id;
END $$;
COMMENT ON FUNCTION add_trusted_contact(uuid, text, e164, otp_channel_t, text) IS
  'POST /v1/me/trusted-contacts (rules 13, 14): the member''s new contact, waiting_opt_in, with exactly one opt_in_request queued in trusted_contact_messages (sent by the sender job, never here). At most trusted_contacts.max live (ceiling 3) and no live duplicate (55000); never the member''s own number (22023). Definer with the 0007 actor guard. Migration 0165 (TRX-353).';
REVOKE ALL ON FUNCTION add_trusted_contact(uuid, text, e164, otp_channel_t, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION remove_trusted_contact(p_actor uuid, p_contact uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t trusted_contacts%ROWTYPE;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  SELECT * INTO t FROM trusted_contacts WHERE id = p_contact AND user_id = p_actor FOR UPDATE;
  IF t.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF t.removed_at IS NOT NULL THEN
    RETURN;
  END IF;
  UPDATE trusted_contacts SET status = 'removed', removed_at = now() WHERE id = t.id;
  -- The contact's live share links stop at once (rule 15's revocation, TRX-037).
  UPDATE meetup_shares SET revoked_at = now() WHERE trusted_contact_id = t.id AND revoked_at IS NULL;
END $$;
COMMENT ON FUNCTION remove_trusted_contact(uuid, uuid) IS
  'DELETE /v1/me/trusted-contacts/{id} (TRX-037): the member''s own contact is removed and its live share links revoked; safe to repeat; another member''s contact is not found. Definer with the 0007 actor guard. Migration 0165 (TRX-353).';
REVOKE ALL ON FUNCTION remove_trusted_contact(uuid, uuid) FROM PUBLIC;

-- 0180 · MOD-13-API-07 (P-0586; TRX-371; MOD-13 plan §4.3 rules 14, 15, 28; api-coordinator
-- 15 Dec 2026). Phase: expand.
-- A trusted contact's reply by SMS: YES opts in, STOP opts out (rule 15), anything else is noted
-- and changes nothing. The API's `/webhooks/twilio-sms` checks Twilio's signature and stores the
-- event once in `webhook_events` (provider `twilio`, type `sms.inbound`) with only the sender's
-- number and the reply's class (`yes`, `stop`, `other`): the text itself is never stored. The
-- worker (`notifications.deliver`) then takes the events here, one at a time (GAP-MOD00-29: the
-- worker picks up `received` rows).
--
-- take_trusted_reply(): claims the oldest such `received` event (`FOR UPDATE SKIP LOCKED`) and,
-- in the same transaction:
--   * no live contact has the number: the event is `processed`, nothing else is written;
--   * one inbound row (`reply_yes`, `reply_stop`, `reply_other`) per live contact with the number;
--   * YES: each contact with the number that is `waiting_opt_in` and whose opt-in was sent
--     becomes `active`. A contact that has opted out stays out (the member removes it and adds it
--     again, which sends a new opt-in);
--   * STOP: opt_out_trusted_number(): every live contact with the number, whichever member's,
--     becomes `opted_out`; their live share links are revoked and their queued outbound messages
--     `suppressed`. No stop confirmation of ours is queued: Twilio's Advanced Opt-Out (kept on,
--     GAP-MOD13-21) answers the STOP itself and blocks later sends to the number, and that reply is
--     rule 15's confirmation (coordinator, 15 Dec 2026). START and UNSTOP are `other`;
--   * a payload without a valid number or class: the event is `failed`, nothing else is written.
-- It returns the event id, the outcome and the number's last four digits, or NULL when nothing is
-- due. The worker logs that and nothing more (rule 28).
--
-- opt_out_trusted_number() is also the worker's when a send is refused with Twilio's 21610 (the
-- number has opted out at Twilio): the message is final and the number's contacts follow, so the
-- app stays in step with Twilio's block (coordinator, 15 Dec 2026).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grant is there.
--   * Every statement is safe to run a second time.

CREATE OR REPLACE FUNCTION opt_out_trusted_number(p_phone e164)
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_changed int;
BEGIN
  UPDATE trusted_contacts t
     SET status = 'opted_out', opted_out_at = now()
   WHERE t.phone = p_phone AND t.removed_at IS NULL AND t.status <> 'opted_out';
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  UPDATE meetup_shares s SET revoked_at = now()
    FROM trusted_contacts t
   WHERE s.trusted_contact_id = t.id AND t.phone = p_phone AND t.removed_at IS NULL
     AND s.revoked_at IS NULL;
  UPDATE trusted_contact_messages m SET status = 'suppressed', lease_until = NULL
    FROM trusted_contacts t
   WHERE m.trusted_contact_id = t.id AND t.phone = p_phone AND t.removed_at IS NULL
     AND m.direction = 'outbound' AND m.status = 'queued';
  RETURN v_changed;
END $$;
COMMENT ON FUNCTION opt_out_trusted_number(e164) IS
  'Rule 15 (MOD-13-API-07, TRX-371): every live contact with the number becomes opted_out, their live shares are revoked and their queued outbound messages suppressed; returns how many contacts changed. Called by take_trusted_reply() on a STOP and by the worker on Twilio''s 21610. Worker only. Migration 0180.';
REVOKE ALL ON FUNCTION opt_out_trusted_number(e164) FROM PUBLIC;

CREATE OR REPLACE FUNCTION take_trusted_reply()
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  ev        webhook_events%ROWTYPE;
  v_from    text;
  v_reply   text;
  v_phone   e164;
  v_kind    text;
  v_matched int;
  v_changed int := 0;
BEGIN
  SELECT * INTO ev FROM webhook_events
   WHERE provider = 'twilio' AND event_type = 'sms.inbound' AND status = 'received'
   ORDER BY received_at, id
   LIMIT 1
   FOR UPDATE SKIP LOCKED;
  IF ev.id IS NULL THEN
    RETURN NULL;
  END IF;

  v_from := ev.payload ->> 'from';
  v_reply := ev.payload ->> 'reply';
  IF v_from IS NULL OR v_from !~ '^\+[1-9][0-9]{6,14}$' OR v_reply IS NULL
     OR v_reply NOT IN ('yes', 'stop', 'other') THEN
    UPDATE webhook_events
       SET status = 'failed', attempts = attempts + 1, last_error = 'unreadable_payload',
           processed_at = now()
     WHERE id = ev.id;
    RETURN jsonb_build_object('event', ev.id, 'outcome', 'unreadable', 'last4', NULL);
  END IF;
  v_phone := v_from::e164;
  v_kind := 'reply_' || v_reply;

  INSERT INTO trusted_contact_messages (trusted_contact_id, direction, kind, channel, provider,
                                        provider_msg_id, status)
  SELECT t.id, 'inbound', v_kind, 'sms', 'twilio', ev.event_id, 'delivered'
    FROM trusted_contacts t
   WHERE t.phone = v_phone AND t.removed_at IS NULL;
  GET DIAGNOSTICS v_matched = ROW_COUNT;

  IF v_matched > 0 AND v_reply = 'yes' THEN
    UPDATE trusted_contacts t
       SET status = 'active', opted_in_at = now()
     WHERE t.phone = v_phone AND t.removed_at IS NULL AND t.status = 'waiting_opt_in'
       AND EXISTS (SELECT 1 FROM trusted_contact_messages m
                    WHERE m.trusted_contact_id = t.id AND m.direction = 'outbound'
                      AND m.kind = 'opt_in_request' AND m.status IN ('sent', 'delivered'));
    GET DIAGNOSTICS v_changed = ROW_COUNT;
  ELSIF v_matched > 0 AND v_reply = 'stop' THEN
    v_changed := opt_out_trusted_number(v_phone);
  END IF;

  UPDATE webhook_events
     SET status = 'processed', attempts = attempts + 1, processed_at = now()
   WHERE id = ev.id;
  RETURN jsonb_build_object(
    'event', ev.id,
    'outcome', CASE
      WHEN v_matched = 0 THEN 'no_contact'
      WHEN v_reply = 'yes' AND v_changed > 0 THEN 'opted_in'
      WHEN v_reply = 'stop' AND v_changed > 0 THEN 'opted_out'
      ELSE 'noted'
    END,
    'contacts', v_matched,
    'last4', right(v_from, 4));
END $$;
COMMENT ON FUNCTION take_trusted_reply() IS
  'notifications.deliver (MOD-13-API-07, TRX-371): takes the oldest received Twilio sms.inbound event and applies the trusted-contact reply (YES opts in where the opt-in was sent; STOP opts out every live contact with the number, revokes their shares and suppresses their queued messages, with no confirmation of ours: Twilio''s Advanced Opt-Out replies; other is noted). Returns the event id, outcome and last four digits, or NULL. Worker only. Migration 0180.';
REVOKE ALL ON FUNCTION take_trusted_reply() FROM PUBLIC;

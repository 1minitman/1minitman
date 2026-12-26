-- 0304 · Inbound webhooks, part 1 (P-1038; TRX-814), as approved by api-coordinator on 25 Dec 2026
-- from the read-only webhook survey. Phase: expand; one policy seed, one table, one new function,
-- one function redefined.
--
-- 1. Rate-limit policy `webhooks.inbound` (L1): every `POST /webhooks/*` counts per caller
--    address, 600 a minute, no lockout (so it fails open when Redis is down, DEC-002). The API
--    attaches it to the webhook routes before the vendor is looked up, so an unknown path, an
--    unconfigured vendor and a forged signature all count. Admin-managed like every policy: the
--    console edits it without a restart.
-- 2. `redirect_event_batches` and claim_redirect_batch(hash) (L4): the website edge's signed
--    redirect-count batches (`POST /public/v1/redirect-events`, 0248) were counted again when
--    replayed inside the 300-second signature window or retried by the edge. The API now keeps the
--    SHA-256 of exactly the signed material (`"<timestamp>." + raw body`) for as long as that batch
--    can pass the signature check, and a batch whose hash is kept is answered as the first was and
--    counted once. A timestamp passes while it is within 300 s of the API clock either way, so one
--    signed batch can arrive over a 600-second span: a hash is kept 600 seconds, then purged inline
--    by the next claim (no job). Only the definer touches the table: SECURITY DEFINER, search_path
--    pinned, EXECUTE revoked from PUBLIC and granted to the member API only; the table itself is
--    revoked from every app login (no row security needed: no login holds a privilege on it).
--    The API runs the claim and record_redirect_counts() in one transaction, so a batch the
--    definer refuses keeps no hash.
-- 3. take_trusted_reply() (L8): redefined from its only definition (0180) with one change, the
--    `signature_valid` predicate, so it never takes a row whose Twilio signature was not valid
--    (the intake stores such rows `ignored`, but nothing in the function itself relied on that).
--    Its EXECUTE stays the worker's only (roles.sql; repeated here, guarded).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     rate_limit_policies would refuse the new row (as for 0233).
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a policy already edited; IF NOT
--     EXISTS for the table and index; CREATE OR REPLACE for both functions; the grants repeat.
--   * Down: DELETE FROM rate_limit_policies WHERE key = 'webhooks.inbound';
--     DROP FUNCTION claim_redirect_batch(sha256_hash); DROP TABLE redirect_event_batches;
--     re-run take_trusted_reply() from 0180.

-- 1 ------------------------------------------------------------------------------------------
INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('webhooks.inbound', 'ip', 600, 60, NULL,
   'POST /webhooks/*',
   'Inbound vendor webhooks: 600 a minute per caller address, counted before the signature is checked (P-1038)')
ON CONFLICT (key) DO NOTHING;

-- 2 ------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS redirect_event_batches (
  batch_hash sha256_hash PRIMARY KEY,
  seen_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_redirect_event_batches_seen ON redirect_event_batches (seen_at);
COMMENT ON TABLE redirect_event_batches IS
  'P-1038 (TRX-814, L4): SHA-256 of each counted edge redirect batch''s signed material ("<timestamp>." + raw body), kept 600 s (the span a signed batch can pass the 300 s window), so a replay or an edge retry is counted once. Written only by claim_redirect_batch().';

CREATE OR REPLACE FUNCTION claim_redirect_batch(p_hash sha256_hash) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_new integer;
BEGIN
  IF p_hash IS NULL THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.redirect_event_batches WHERE seen_at < now() - interval '600 seconds';
  INSERT INTO public.redirect_event_batches (batch_hash) VALUES (p_hash)
  ON CONFLICT (batch_hash) DO NOTHING;
  GET DIAGNOSTICS v_new = ROW_COUNT;
  RETURN v_new = 1;
END;
$$;
REVOKE ALL ON FUNCTION claim_redirect_batch(sha256_hash) FROM PUBLIC;
COMMENT ON FUNCTION claim_redirect_batch(sha256_hash) IS
  'P-1038 (TRX-814, L4): true when this signed redirect batch is new (its hash is now kept), false when it was already counted within 600 s. Purges older hashes first. Member API only, in the same transaction as record_redirect_counts().';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    REVOKE ALL ON redirect_event_batches FROM app_api;
    GRANT EXECUTE ON FUNCTION claim_redirect_batch(sha256_hash) TO app_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    REVOKE ALL ON redirect_event_batches FROM app_admin_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    REVOKE ALL ON redirect_event_batches FROM app_worker;
  END IF;
END $$;

-- 3 ------------------------------------------------------------------------------------------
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
     AND signature_valid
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
  'notifications.deliver (MOD-13-API-07, TRX-371): takes the oldest received, correctly signed Twilio sms.inbound event and applies the trusted-contact reply (YES opts in where the opt-in was sent; STOP opts out every live contact with the number, revokes their shares and suppresses their queued messages, with no confirmation of ours: Twilio''s Advanced Opt-Out replies; other is noted). Returns the event id, outcome and last four digits, or NULL. Worker only. Migrations 0180, 0304 (signature_valid, P-1038).';
REVOKE ALL ON FUNCTION take_trusted_reply() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION take_trusted_reply() TO app_worker;
  END IF;
END $$;

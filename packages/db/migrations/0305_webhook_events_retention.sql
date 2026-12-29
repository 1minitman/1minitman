-- 0305 · P-1037 (TRX-813): inbound webhook payloads are not kept forever.
--
-- webhook_events kept every vendor body indefinitely, unverified ones included, and erasure did not
-- touch it: a payment's customer e-mail and card digits, a bounce's recipient, a trusted contact's
-- number (P-1035 survey). From here:
--   * `webhooks.retention_days` (seeded 180, the dispute lookback; the final period is an owner
--     item) bounds how long a body is kept. `webhooks.scrub` (daily) empties the payload of every
--     row older than that which is done with (processed, failed or ignored) and of every
--     unverified row at any age; the row itself stays (id, provider, event id and type, status,
--     signature flag, attempts, attempt log, times), so the dedupe, the webhook health board and
--     the counts keep working. A failed row is scrubbed at the window too, so an A19 replay is
--     possible only within it (coordinator, 25 Dec 2026). A row still `received` (waiting, or a
--     hand-off not yet applied) is never scrubbed.
--   * erasure.run empties a member's rows at once (`scrub_member_webhook_events`): rows naming the
--     member's id where our bodies put it, rows of the member's subscriptions' events and
--     Flutterwave payments, rows naming the member's e-mail (Flutterwave's customer, Resend's
--     recipient) and Twilio replies from the member's trusted contacts' numbers. It runs first in
--     erasure, before the e-mail is anonymised and the contacts are deleted.
--
--   * Data and functions only; safe on a live database and to run a second time.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: drop the two functions, the index and the column; delete the key and the job row.

ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS scrubbed_at timestamptz;
COMMENT ON COLUMN webhook_events.scrubbed_at IS
  'P-1037 (TRX-813): when the payload was emptied (retention window, an unverified body, or the member''s erasure); null while it is kept.';

CREATE INDEX IF NOT EXISTS idx_webhooks_unscrubbed ON webhook_events (received_at)
  WHERE scrubbed_at IS NULL;

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('webhooks.retention_days', '180', 'int',
   'Days an inbound webhook''s body is kept once it is done with (processed, failed or ignored); webhooks.scrub empties it after that, keeping the row. An unverified body is emptied at once. Proposed: the final period is an owner item',
   false, 'TRX-813; P-1037', 30, 3650, 'days', 'billing')
ON CONFLICT (key) DO NOTHING;

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron) VALUES
 ('webhooks.scrub', 'daily',
  'Empty the stored body of inbound webhooks past webhooks.retention_days, and of unverified ones, keeping each row',
  'A19', false, true, true, 'TRX-813; P-1037', '17 3 * * *')
ON CONFLICT (name) DO NOTHING;

-- Up to p_limit rows per call, oldest first; the number emptied (0: nothing is left).
CREATE OR REPLACE FUNCTION scrub_webhook_events(p_days integer, p_limit integer)
RETURNS integer
LANGUAGE sql SET search_path = public, pg_temp AS $$
  WITH due AS (
    SELECT id FROM webhook_events
     WHERE scrubbed_at IS NULL
       AND status IN ('processed', 'failed', 'ignored')
       AND (NOT signature_valid OR received_at < now() - make_interval(days => p_days))
     ORDER BY received_at, id
     LIMIT p_limit
       FOR UPDATE SKIP LOCKED),
  done AS (
    UPDATE webhook_events w
       SET payload = '{}'::jsonb, last_error = NULL, scrubbed_at = now()
      FROM due
     WHERE w.id = due.id
    RETURNING 1)
  SELECT count(*)::integer FROM done;
$$;
REVOKE ALL ON FUNCTION scrub_webhook_events(integer, integer) FROM PUBLIC;
COMMENT ON FUNCTION scrub_webhook_events(integer, integer) IS
  'P-1037 (TRX-813): webhooks.scrub. Empties the payload (and last_error) of up to p_limit rows that are done with and older than p_days, or unverified at any age; never a received row. Returns the number emptied.';

-- A member's rows, emptied for erasure; the number emptied.
CREATE OR REPLACE FUNCTION scrub_member_webhook_events(p_member uuid)
RETURNS integer
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_email text;
  v_count integer;
BEGIN
  SELECT lower(email::text) INTO v_email FROM users WHERE id = p_member;
  WITH mine AS (
    SELECT w.id FROM webhook_events w
     WHERE w.scrubbed_at IS NULL AND w.status <> 'received'
       AND (
         -- Our own bodies: RevenueCat's subscriber, every hand-off's member.
         w.payload #>> '{event,app_user_id}' = p_member::text
         OR w.payload #>> '{data,member_id}' = p_member::text
         -- The events that changed the member's subscriptions.
         OR w.id IN (SELECT e.webhook_event_id FROM subscription_events e
                       JOIN subscriptions s ON s.id = e.subscription_id
                      WHERE s.user_id = p_member AND e.webhook_event_id IS NOT NULL)
         -- The member's Flutterwave payments, by their reference (`flutterwave:<tx_ref>`).
         OR (w.provider = 'flutterwave'
             AND w.payload #>> '{data,tx_ref}' IN (
               SELECT substr(t.idempotency_key, length('flutterwave:') + 1) FROM transactions t
                WHERE t.user_id = p_member AND t.idempotency_key LIKE 'flutterwave:%'))
         -- The member's e-mail: Flutterwave's customer, Resend's recipient (a string or a list).
         OR (v_email IS NOT NULL AND (
               lower(w.payload #>> '{data,customer,email}') = v_email
               OR (w.provider = 'resend' AND EXISTS (
                     SELECT 1 FROM jsonb_array_elements_text(
                       CASE jsonb_typeof(w.payload #> '{data,to}')
                         WHEN 'array' THEN w.payload #> '{data,to}'
                         WHEN 'string' THEN jsonb_build_array(w.payload #> '{data,to}')
                         ELSE '[]'::jsonb END) AS r(address)
                      WHERE lower(trim(r.address)) = v_email))))
         -- A trusted contact's reply, from a number the member named (coordinator, 25 Dec 2026).
         OR (w.provider = 'twilio'
             AND w.payload ->> 'from' IN (SELECT c.phone::text FROM trusted_contacts c
                                           WHERE c.user_id = p_member))
       )
       FOR UPDATE OF w),
  done AS (
    UPDATE webhook_events w
       SET payload = '{}'::jsonb, last_error = NULL, scrubbed_at = now()
      FROM mine
     WHERE w.id = mine.id
    RETURNING 1)
  SELECT count(*)::integer INTO v_count FROM done;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION scrub_member_webhook_events(uuid) FROM PUBLIC;
COMMENT ON FUNCTION scrub_member_webhook_events(uuid) IS
  'P-1037 (TRX-813): erasure.run. Empties the payload of the member''s webhook rows, matched by the member id in our bodies, the member''s subscription events and Flutterwave references, the member''s e-mail (Flutterwave customer, Resend recipient) and the member''s trusted contacts'' numbers (Twilio replies); never a received row. Run before the e-mail is anonymised and the contacts are deleted.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION scrub_webhook_events(integer, integer) TO app_worker;
    GRANT EXECUTE ON FUNCTION scrub_member_webhook_events(uuid) TO app_worker;
  END IF;
END $$;

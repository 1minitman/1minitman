-- 0127 · MOD-10-API-09 (P-0522; TRX-310; MOD-10 plan §4.2 "Ports this module implements", §8 task
-- 10; GAP-MOD10-29, GAP-MOD10-71 to GAP-MOD10-75; api-coordinator 14 Dec 2026). Phase: expand.
-- The database half of the real adapters behind the MOD-05, MOD-06, MOD-09 and MOD-16 ports. Every
-- money or grant write goes through these definers (or the worker), as the rest of MOD-10 does.
--
-- 1. claim_badge_payment(member, application, environments): MOD-06's BadgePayment at submit. The
--    member's oldest succeeded Black Badge purchase of a served environment that no other
--    application holds; claiming it clears `transactions.fulfilment_pending_at` (GAP-MOD10-29: a
--    store or web payment waits there until a submit claims it). A payment with a refund in
--    flight or done is never claimed. A payment no application claims stays pending, on A19's
--    list, for an admin refund (no automatic refund; GAP-MOD10-73). A member has one open
--    application (MOD-06's uq_badge_open), and claims for one member run one at a time (an
--    advisory lock), so two submits cannot both take one payment. No unique index on
--    `badge_applications.payment_transaction_id`: MOD-06 lets a later application keep a payment
--    an earlier one held (its reuse rules).
-- 2. request_web_billing_handoff(member, kind, requested_by): MOD-05's suspension pause and resume,
--    its ban's cancel at period end, and MOD-16's erasure cancel. Stores a `webhook_events`
--    hand-off for the member's live Flutterwave subscription, as P-0516's `cancel:` does, which
--    billing.sync applies (and webhooks.retry retries). Store subscriptions keep billing (MOD-05
--    rule 11, AD-25): no hand-off, NULL.
-- 3. record_billing_credit(member, restriction, days, reason): MOD-09's CreditPort. A
--    `billing_credits` row with the next free `part` for that restriction and reason (0113's unique
--    index), then applied as in 4.
-- 4. apply_billing_credit(credit): a `restriction_credit` grant of the member's paid plan for the
--    credited days, through grant_entitlement (the only writer, 0115), from the later of now and
--    the end of any other credit; `applied_at` set. With no paid plan the row waits unapplied
--    (GAP-MOD10-74). MOD-05's applyCredit calls it for the rows it writes.
--
-- Each function: SECURITY DEFINER, search_path pinned, the 0007 actor guard (a member context may
-- only name itself; without one only a BYPASSRLS login or the owner), EXECUTE from roles.sql only.
--
-- Run notes
--   * Functions only; no table change. Safe to run a second time.
--   * Down: drop the four functions.

-- 1 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION claim_badge_payment(p_member uuid, p_application uuid, p_environments text[])
RETURNS TABLE (transaction_id uuid, provider text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r record;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- One claim per member at a time: the next statement's snapshot is taken after an earlier
  -- claim committed, so it sees that claim's application holding the payment.
  PERFORM pg_advisory_xact_lock(hashtextextended('badge.claim:' || p_member::text, 0));
  SELECT t.id, t.provider::text AS provider INTO r
    FROM transactions t JOIN products p ON p.id = t.product_id
   WHERE t.user_id = p_member AND p.code = 'black_badge'
     AND t.kind = 'purchase' AND t.status = 'succeeded'
     AND t.environment = ANY(p_environments)
     AND NOT EXISTS (SELECT 1 FROM badge_applications b
                      WHERE b.payment_transaction_id = t.id AND b.id <> p_application)
     -- A payment being refunded, or refunded (rule 15 counts these), pays for nothing.
     AND NOT EXISTS (SELECT 1 FROM refunds rf
                      WHERE rf.transaction_id = t.id
                        AND rf.status IN ('pending_approval', 'pending', 'processing', 'succeeded'))
   ORDER BY t.occurred_at, t.id
   LIMIT 1
   FOR UPDATE OF t;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE transactions SET fulfilment_pending_at = NULL
   WHERE id = r.id AND fulfilment_pending_at IS NOT NULL;
  RETURN QUERY SELECT r.id, r.provider;
END $$;
REVOKE EXECUTE ON FUNCTION claim_badge_payment(uuid, uuid, text[]) FROM PUBLIC;
COMMENT ON FUNCTION claim_badge_payment(uuid, uuid, text[]) IS 'MOD-06 BadgePayment at submit (P-0522, TRX-310): the member''s oldest succeeded Black Badge purchase of a served environment that no other application holds; claiming it clears fulfilment_pending_at (GAP-MOD10-29). No row: none (402 in MOD-06).';

-- 2 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION request_web_billing_handoff(p_member uuid, p_kind text, p_requested_by text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_sub uuid; v_event text;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'a member does not request billing hand-offs' USING ERRCODE = '42501';
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE = '42501';
  END IF;
  IF p_kind NOT IN ('pause', 'resume', 'cancel_at_period_end', 'erasure_cancel') THEN
    RAISE EXCEPTION 'unknown hand-off %', p_kind USING ERRCODE = '22023';
  END IF;
  SELECT s.id INTO v_sub FROM subscriptions s
   WHERE s.user_id = p_member AND s.provider = 'flutterwave'
     AND s.status IN ('active', 'grace', 'cancelled', 'paused')
   ORDER BY s.created_at DESC, s.id DESC
   LIMIT 1;
  IF v_sub IS NULL THEN
    RETURN NULL;   -- no web plan: a store plan keeps billing (MOD-05 rule 11, AD-25)
  END IF;
  -- Pause and resume can repeat over a subscription's life (event_id is unique per provider), so
  -- each request is its own row; a ban's cancel and an erasure cancel happen once per subscription.
  v_event := CASE p_kind
    WHEN 'pause' THEN 'pause:' || v_sub::text || ':' || uuid_v7()::text
    WHEN 'resume' THEN 'resume:' || v_sub::text || ':' || uuid_v7()::text
    WHEN 'cancel_at_period_end' THEN 'cancel:' || v_sub::text
    ELSE 'erasure_cancel:' || v_sub::text
  END;
  INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
  VALUES ('flutterwave', v_event,
          'subscription.' || CASE WHEN p_kind = 'cancel_at_period_end' THEN 'cancel' ELSE p_kind END,
          true,
          jsonb_build_object(
            'source', CASE WHEN p_kind = 'cancel_at_period_end' THEN 'cancel' ELSE p_kind END,
            'data', jsonb_build_object('subscription_id', v_sub, 'member_id', p_member,
                                       'requested_by', p_requested_by,
                                       'reasons', CASE WHEN p_kind = 'cancel_at_period_end'
                                                       THEN '["other"]'::jsonb ELSE '[]'::jsonb END)))
  ON CONFLICT (provider, event_id) DO NOTHING;
  RETURN v_event;
END $$;
REVOKE EXECUTE ON FUNCTION request_web_billing_handoff(uuid, text, text) FROM PUBLIC;
COMMENT ON FUNCTION request_web_billing_handoff(uuid, text, text) IS 'MOD-05 pause/resume/ban cancel and MOD-16 erasure cancel (P-0522, TRX-310): a webhook_events hand-off for the member''s live Flutterwave subscription, applied by billing.sync; NULL with no web plan (store plans keep billing).';

-- 4 (3 calls it) ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION apply_billing_credit(p_credit uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE c billing_credits%ROWTYPE; v_plan plan_t; v_from timestamptz;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'a member does not apply credits' USING ERRCODE = '42501';
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO c FROM billing_credits WHERE id = p_credit FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown credit' USING ERRCODE = 'P0002';
  END IF;
  IF c.applied_at IS NOT NULL THEN
    RETURN true;   -- applied already (idempotent)
  END IF;
  SELECT s.plan_code INTO v_plan FROM subscriptions s
   WHERE s.user_id = c.user_id AND s.status IN ('active', 'grace', 'cancelled', 'paused', 'trialing')
   ORDER BY s.created_at DESC, s.id DESC
   LIMIT 1;
  IF v_plan IS NULL OR v_plan NOT IN ('premium', 'gold') THEN
    RETURN false;  -- no paid plan to credit: the row waits (GAP-MOD10-74)
  END IF;
  -- Credits run back to back: from now, or from the end of the member's last credit still running.
  SELECT greatest(now(), coalesce(max(g.ends_at), now())) INTO v_from
    FROM entitlement_grants g
   WHERE g.user_id = c.user_id AND g.source = 'restriction_credit' AND g.revoked_at IS NULL;
  PERFORM grant_entitlement(c.user_id, 'restriction_credit', c.id, v_plan, v_from,
                            v_from + make_interval(days => c.days), 'billing_credit:' || c.reason);
  UPDATE billing_credits SET applied_at = now(), subscription_id = coalesce(subscription_id,
         (SELECT s.id FROM subscriptions s WHERE s.user_id = c.user_id
           ORDER BY s.created_at DESC, s.id DESC LIMIT 1))
   WHERE id = c.id;
  RETURN true;
END $$;
REVOKE EXECUTE ON FUNCTION apply_billing_credit(uuid) FROM PUBLIC;
COMMENT ON FUNCTION apply_billing_credit(uuid) IS 'MOD-05 applyCredit and MOD-09 credit (P-0522, TRX-310): a restriction_credit grant of the member''s paid plan for the credited days, back to back with any running credit, through grant_entitlement; false (row kept) with no paid plan.';

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_billing_credit(p_member uuid, p_restriction uuid, p_days int, p_reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_part smallint; v_id uuid;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'a member does not record credits' USING ERRCODE = '42501';
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE = '42501';
  END IF;
  -- One booking per restriction and reason at a time: the next part is read under this lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('billing.credit:' || p_restriction::text || ':' || p_reason, 0));
  SELECT coalesce(max(part), 0) + 1 INTO v_part FROM billing_credits
   WHERE restriction_id = p_restriction AND reason = p_reason;
  INSERT INTO billing_credits (user_id, days, reason, restriction_id, part)
  VALUES (p_member, p_days, p_reason, p_restriction, v_part)
  RETURNING id INTO v_id;
  PERFORM apply_billing_credit(v_id);
  RETURN v_id;
END $$;
REVOKE EXECUTE ON FUNCTION record_billing_credit(uuid, uuid, int, text) FROM PUBLIC;
COMMENT ON FUNCTION record_billing_credit(uuid, uuid, int, text) IS 'MOD-09 CreditPort.credit (P-0522, TRX-310): a billing_credits row with the next free part for the restriction and reason (0113), then apply_billing_credit.';

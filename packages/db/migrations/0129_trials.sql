-- 0129 · MOD-10-API-06 (P-0513; TRX-300; MOD-10 plan §4.1 BL7, §4.3 rule 12; GAP-MOD10-07,
-- GAP-MOD10-38 to GAP-MOD10-42; api-coordinator 14 Dec 2026). Phase: expand.
-- The Premium trial: once per verified person, keyed on the person's identity, not the account.
--
-- 1. The identity key (rule 12, ruled; keyed, api-coordinator 15 Dec 2026): HMAC-SHA256 under
--    the server secret TRIAL_IDENTITY_KEY of a fixed context and the member's live face-template
--    dedupe fingerprint, so it is the same person across accounts, is never the fingerprint, and
--    cannot be recomputed from the database alone (it is kept after erasure). The secret never
--    enters the database: the API (and billing.sync) read the fingerprint through
--    trial_identity_fingerprint(), compute the key, and pass it in. Outside production without the
--    secret the key is unkeyed (GAP-MOD10-96); in production without it there is no key. No key:
--    no trial (reason `identity_unavailable`).
--    trial_identity_fingerprint(member, event): a member's own live fingerprint under the 0007
--    actor guard, nothing for another member; billing.sync's only for the member named on the
--    RevenueCat event it is applying. Only definers read `face_templates` otherwise (TRX-199).
-- 2. trial_eligibility(member, key): eligible, the trial length and the first reason it is not. In
--    order: no Black Badge (`verification_required`), a live Premium or Gold subscription
--    (`subscription_exists`), no identity key (`identity_unavailable`), a trial already used for
--    that identity (`trial_already_used`), no trial on the Premium price (`no_trial_price`).
--    GET /v1/billing/trial and MOD-06's B11 read it.
-- 3. start_trial(member, key): the web trial (no card; ruling Q1). Writes the `trials` row (provider
--    flutterwave, ends at now plus the Premium web price's `trial_days`) and a `trial_start:<id>`
--    hand-off: billing.sync grants Premium to that end through grant_entitlement, the only writer
--    of grants (rule 4; ruling 14 Dec 2026: a member context cannot call it), and tells the app.
--    A live trial of the member answers itself (idempotent). Refusals are coded MT001 to MT005,
--    in the order of 2. Two accounts of one person starting at once: the second insert waits on the
--    unique identity key and is refused MT003, never a 500.
-- 4. cancel_trial(member): cancels the member's live trial; access stays to `ends_at` (ruled).
-- 5. record_store_trial(member, provider, subscription, ends_at, key): billing.sync records a store
--    trial. A duplicate identity (or none) cannot be refused (Apple or Google granted it): the
--    function answers the flag, billing.sync writes it on the subscription's event for A19, and
--    nothing is revoked (Q4).
--
-- Each function: SECURITY DEFINER, search_path pinned, the 0007 actor guard, EXECUTE from roles.sql.
--
-- Run notes
--   * Functions only. Safe to run a second time.
--   * Down: drop the five functions.

-- 1 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trial_identity_fingerprint(p_member uuid, p_event uuid DEFAULT NULL)
RETURNS bytea
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_fingerprint bytea;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    -- The member API: the caller's own fingerprint only.
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  ELSIF NOT EXISTS (SELECT 1 FROM webhook_events w
                     WHERE w.id = p_event AND w.provider = 'revenuecat' AND w.status = 'received'
                       AND w.payload -> 'event' ->> 'app_user_id' = p_member::text) THEN
    -- billing.sync: only the member named on the store event it is applying.
    RAISE EXCEPTION 'no store event for this member' USING ERRCODE = '42501';
  END IF;
  SELECT f.dedupe_fingerprint INTO v_fingerprint
    FROM face_templates f
   WHERE f.user_id = p_member AND f.deleted_at IS NULL AND f.dedupe_fingerprint IS NOT NULL
   ORDER BY f.created_at DESC
   LIMIT 1;
  RETURN v_fingerprint;
END $$;
REVOKE EXECUTE ON FUNCTION trial_identity_fingerprint(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION trial_identity_fingerprint(uuid, uuid) IS 'The live face dedupe fingerprint the trial identity key is computed from outside the database (P-0513, TRX-300 keyed): the calling member''s own, or billing.sync''s for the member on the RevenueCat event it applies; NULL without one.';

-- 2 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trial_eligibility(p_member uuid, p_key bytea)
RETURNS TABLE (eligible boolean, trial_days int, reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_days int;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_key IS NOT NULL AND octet_length(p_key) <> 32 THEN
    RAISE EXCEPTION 'trial identity key must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  SELECT pr.trial_days INTO v_days
    FROM prices pr JOIN products p ON p.id = pr.product_id
   WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave' AND pr.valid_to IS NULL
   ORDER BY pr.version DESC LIMIT 1;
  v_days := coalesce(v_days, 0);
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_member AND u.is_verified) THEN
    RETURN QUERY SELECT false, v_days, 'verification_required'::text; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM subscriptions s
              WHERE s.user_id = p_member AND s.plan_code IN ('premium', 'gold')
                AND s.status IN ('trialing', 'active', 'grace', 'on_hold', 'cancelled', 'paused')
                AND s.current_period_end > now()) THEN
    RETURN QUERY SELECT false, v_days, 'subscription_exists'::text; RETURN;
  END IF;
  IF p_key IS NULL THEN
    RETURN QUERY SELECT false, v_days, 'identity_unavailable'::text; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM trials t WHERE t.identity_key_hash = p_key AND t.plan_code = 'premium') THEN
    RETURN QUERY SELECT false, v_days, 'trial_already_used'::text; RETURN;
  END IF;
  IF v_days < 1 THEN
    RETURN QUERY SELECT false, v_days, 'no_trial_price'::text; RETURN;
  END IF;
  RETURN QUERY SELECT true, v_days, NULL::text;
END $$;
REVOKE EXECUTE ON FUNCTION trial_eligibility(uuid, bytea) FROM PUBLIC;
COMMENT ON FUNCTION trial_eligibility(uuid, bytea) IS 'Whether the member may start the Premium trial, its length, and the first reason not (P-0513, TRX-300; rule 12): Black Badge, no live paid plan, an identity key (computed outside the database), unused, a trial price.';

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION start_trial(p_member uuid, p_key bytea)
RETURNS TABLE (trial_id uuid, started_at timestamptz, ends_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e record; v_id uuid; v_start timestamptz := now(); v_end timestamptz;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- One start per member at a time.
  PERFORM pg_advisory_xact_lock(hashtextextended('billing.member:' || p_member::text, 0));
  -- Asked again while it runs: the live trial answers (idempotent).
  RETURN QUERY
    SELECT t.id, t.started_at, t.ends_at FROM trials t
     WHERE t.user_id = p_member AND t.cancelled_at IS NULL AND t.converted_at IS NULL
       AND t.ends_at > now()
     ORDER BY t.started_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN;
  END IF;
  SELECT * INTO e FROM trial_eligibility(p_member, p_key);
  IF NOT e.eligible THEN
    RAISE EXCEPTION 'trial refused: %', e.reason USING ERRCODE = CASE e.reason
      WHEN 'verification_required' THEN 'MT001'
      WHEN 'subscription_exists' THEN 'MT002'
      WHEN 'trial_already_used' THEN 'MT003'
      WHEN 'identity_unavailable' THEN 'MT004'
      ELSE 'MT005' END;
  END IF;
  v_end := v_start + make_interval(days => e.trial_days);
  BEGIN
    INSERT INTO trials (user_id, identity_key_hash, plan_code, provider, started_at, ends_at)
    VALUES (p_member, p_key, 'premium', 'flutterwave', v_start, v_end)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    -- Another account of the same person (or its store trial) got there first: used, not a 500.
    -- UNIQUE (identity_key_hash, plan_code) makes the second insert wait for the first's commit.
    RAISE EXCEPTION 'trial refused: trial_already_used' USING ERRCODE = 'MT003';
  END;
  -- billing.sync grants it through grant_entitlement (rule 4) and tells the app.
  INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
  VALUES ('flutterwave', 'trial_start:' || v_id::text, 'trial.start', true,
          jsonb_build_object('source', 'trial_start',
                             'data', jsonb_build_object('trial_id', v_id, 'member_id', p_member)))
  ON CONFLICT (provider, event_id) DO NOTHING;
  RETURN QUERY SELECT v_id, v_start, v_end;
END $$;
REVOKE EXECUTE ON FUNCTION start_trial(uuid, bytea) FROM PUBLIC;
COMMENT ON FUNCTION start_trial(uuid, bytea) IS 'The web Premium trial, no card (P-0513, TRX-300; rule 12): the trials row and a trial_start hand-off that billing.sync grants through grant_entitlement; the live trial answers a repeat; refusals MT001 to MT005.';

-- 4 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cancel_trial(p_member uuid)
RETURNS TABLE (trial_id uuid, ends_at timestamptz, cancelled_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- Access stays to ends_at (the grant is left as it is): cancelling stops the conversion prompt.
  RETURN QUERY
    UPDATE trials t SET cancelled_at = coalesce(t.cancelled_at, now())
     WHERE t.id = (SELECT x.id FROM trials x
                    WHERE x.user_id = p_member AND x.converted_at IS NULL AND x.ends_at > now()
                    ORDER BY x.started_at DESC LIMIT 1)
    RETURNING t.id, t.ends_at, t.cancelled_at;
END $$;
REVOKE EXECUTE ON FUNCTION cancel_trial(uuid) FROM PUBLIC;
COMMENT ON FUNCTION cancel_trial(uuid) IS 'Cancels the member''s live trial (P-0513, TRX-300); access stays to ends_at. No row: no live trial.';

-- 5 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_store_trial(p_member uuid, p_provider payment_provider_t,
                                              p_subscription uuid, p_ends_at timestamptz,
                                              p_key bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_flag text;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'a member does not record store trials' USING ERRCODE = '42501';
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM trials t WHERE t.subscription_id = p_subscription) THEN
    RETURN 'recorded';   -- recorded already (a replayed event)
  END IF;
  IF p_key IS NOT NULL AND octet_length(p_key) <> 32 THEN
    RAISE EXCEPTION 'trial identity key must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  IF p_key IS NULL THEN
    v_flag := 'identity_unavailable';
  ELSIF EXISTS (SELECT 1 FROM trials t WHERE t.identity_key_hash = p_key AND t.plan_code = 'premium') THEN
    v_flag := 'trial_already_used';
  ELSE
    INSERT INTO trials (user_id, identity_key_hash, plan_code, provider, subscription_id,
                        started_at, ends_at)
    VALUES (p_member, p_key, 'premium', p_provider, p_subscription, least(now(), p_ends_at - interval '1 second'),
            p_ends_at)
    ON CONFLICT (identity_key_hash, plan_code) DO NOTHING;
    IF FOUND THEN
      RETURN 'recorded';
    END IF;
    v_flag := 'trial_already_used';
  END IF;
  -- The store granted it: kept; the caller writes the flag on its event for A19 (Q4).
  RETURN v_flag;
END $$;
REVOKE EXECUTE ON FUNCTION record_store_trial(uuid, payment_provider_t, uuid, timestamptz, bytea) FROM PUBLIC;
COMMENT ON FUNCTION record_store_trial(uuid, payment_provider_t, uuid, timestamptz, bytea) IS 'billing.sync records a store trial (P-0513, TRX-300): a trials row for the identity (recorded), or the flag identity_unavailable / trial_already_used that billing.sync writes on its event for A19; nothing is revoked.';

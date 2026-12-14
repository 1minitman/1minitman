-- 0118 · MOD-10-API-05a (P-0510; TRX-298; MOD-10 plan §4.1 BL1/BL2 reads, §11 "Billing tables
-- have no RLS policy"; GAP-MOD10-33). Members read their own billing rows, and nothing else.
--
-- 1. Row-level security on the six billing tables a member reads: `subscriptions`,
--    `subscription_events` (through its subscription), `transactions`, `invoices`,
--    `payment_methods` and `trials`. Each has one SELECT policy, the member's own rows; there is
--    no member write policy, and roles.sql takes app_api's INSERT, UPDATE and DELETE on them, so
--    the member API (app_api, no BYPASSRLS) writes none of them on either count. The
--    worker and the admin API bypass RLS and are unchanged; their writes stay where MOD-10 puts
--    them (billing.sync, the Flutterwave routes through definers, the admin routes).
-- 2. Column bounds (roles/roles.sql): app_api reads no vendor reference (subscription, original
--    transaction, transaction and invoice ids at the provider, the card token reference), no
--    identity hash, no fee, device or IP country, no webhook payload, and nothing of
--    `billing_customers`. A column added later is unreadable to app_api until it is granted.
-- 3. invoice_pdf_key(invoice): the storage key of a member's own rendered invoice, for the signed
--    URL of GET /v1/me/invoices/{id}/pdf, since app_api may not read `invoices.pdf_storage_key`.
--    A definer with the 0007 actor guard and a pinned search path: in a member context it answers
--    NULL for any invoice not the member's (also an erased member's), and NULL while the PDF is
--    not rendered; the route answers 404 for an invoice RLS does not show and 409 for NULL.
-- 4. record_sandbox_badge_purchase(user, application): MOD-06's PLACEHOLDER sandbox Black Badge
--    purchase (GAP-MOD06-25, P-0415), which the member API wrote itself and may no longer under
--    item 1. The same statement as a definer: the 0007 guard (in a member context the user must be
--    the member; with no member context it is refused), refused in production (app_env(), TRX-187)
--    so no paid row is ever minted there, only for the member's own badge application
--    (coordinator), one row per application (its idempotency key), the
--    existing row returned on a repeat. Shape agreed with `web-bill-portal` (owner of #415, #420),
--    whose caller switches to it at whichever lands second.
--
-- Run notes
--   * Policies, one function; no data changes. Safe on a live database; re-running changes nothing.
--   * The member API had no reader of these tables before MOD-10; MOD-06's PLACEHOLDER sandbox
--     badge purchase (GAP-MOD06-25), its one writer, moves to item 4's function.
--   * Down: DISABLE ROW LEVEL SECURITY on the six tables, drop the policies and the function, and
--     restore the table-wide grants in roles.sql; drop record_sandbox_badge_purchase().

ALTER TABLE subscriptions       ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactions        ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices            ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_methods     ENABLE ROW LEVEL SECURITY;
ALTER TABLE trials              ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS subscriptions_own ON subscriptions;
CREATE POLICY subscriptions_own ON subscriptions FOR SELECT
  USING (user_id = app_current_user_id());
DROP POLICY IF EXISTS subscription_events_own ON subscription_events;
CREATE POLICY subscription_events_own ON subscription_events FOR SELECT
  USING (EXISTS (SELECT 1 FROM subscriptions s
                  WHERE s.id = subscription_events.subscription_id
                    AND s.user_id = app_current_user_id()));
DROP POLICY IF EXISTS transactions_own ON transactions;
CREATE POLICY transactions_own ON transactions FOR SELECT
  USING (user_id = app_current_user_id());
DROP POLICY IF EXISTS invoices_own ON invoices;
CREATE POLICY invoices_own ON invoices FOR SELECT
  USING (user_id = app_current_user_id());
DROP POLICY IF EXISTS payment_methods_own ON payment_methods;
CREATE POLICY payment_methods_own ON payment_methods FOR SELECT
  USING (user_id = app_current_user_id());
DROP POLICY IF EXISTS trials_own ON trials;
CREATE POLICY trials_own ON trials FOR SELECT
  USING (user_id = app_current_user_id());

CREATE OR REPLACE FUNCTION invoice_pdf_key(p_invoice uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_key text;
BEGIN
  -- 0007 actor guard: a member reads only their own invoice's key.
  IF app_current_user_id() IS NULL
     AND NOT (pg_has_role(session_user, current_user, 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT i.pdf_storage_key INTO v_key FROM public.invoices i
   WHERE i.id = p_invoice
     AND (app_current_user_id() IS NULL OR i.user_id = app_current_user_id());
  RETURN v_key;
END $$;
COMMENT ON FUNCTION invoice_pdf_key(uuid) IS
  'MOD-10-API-05a (P-0510, TRX-298): the storage key of the caller''s own rendered invoice, NULL for another member''s or an unrendered one. app_api may not read invoices.pdf_storage_key.';
REVOKE ALL ON FUNCTION invoice_pdf_key(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION record_sandbox_badge_purchase(p_user uuid, p_application uuid)
RETURNS TABLE (transaction_id uuid, provider payment_provider_t)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_key text := 'badge_sandbox:' || p_application::text;
BEGIN
  -- 0007 actor guard: only the member, in their own context.
  IF app_current_user_id() IS NULL OR p_user IS DISTINCT FROM app_current_user_id() THEN
    RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
  END IF;
  IF public.app_env() = 'production' THEN
    RAISE EXCEPTION 'no sandbox purchase in production' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.badge_applications b
                  WHERE b.id = p_application AND b.user_id = p_user) THEN
    RAISE EXCEPTION 'not the member''s badge application' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                   idempotency_key, kind, status, amount_usd_cents, payment_method,
                                   environment)
  SELECT p_user, pr.product_id, pr.id, pr.provider, 'sandbox:' || p_application::text, v_key,
         'purchase', 'succeeded', pr.amount_usd_cents, 'store', 'sandbox'
    FROM public.prices pr JOIN public.products p ON p.id = pr.product_id
   WHERE p.code = 'black_badge' AND pr.provider = 'app_store'
   ORDER BY pr.version DESC
   LIMIT 1
  ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN QUERY SELECT t.id, t.provider FROM public.transactions t
                WHERE t.idempotency_key = v_key AND t.user_id = p_user;
END $$;
COMMENT ON FUNCTION record_sandbox_badge_purchase(uuid, uuid) IS
  'PLACEHOLDER (GAP-MOD06-25) until MOD-10: the member''s sandbox Black Badge purchase for one application, outside production only; the existing row on a repeat. P-0510, TRX-298.';
REVOKE ALL ON FUNCTION record_sandbox_badge_purchase(uuid, uuid) FROM PUBLIC;

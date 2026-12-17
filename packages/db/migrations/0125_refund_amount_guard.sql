-- 0125 · MOD-10-API-08 (P-0519; TRX-308; plan §4.1 rules 13–15; coordinator, 14 Dec 2026)
--
-- 1. Rule 15 in the database: a refund never takes more than the transaction paid, less the
--    refunds already asked for or made. `refund_approval_guard()` keeps rule 14 here already; this
--    keeps rule 15 beside it, so no caller (the approval executor, the system refund port, the
--    worker) can pass it. Requests waiting for approval or the provider count as well as finished
--    ones, so two approved requests cannot both pass (coordinator, 14 Dec 2026). The paid
--    transaction's row is locked first, so two refunds of one transaction at once are decided one
--    after the other.
-- 2. `refunds.store_guided` (coordinator, 14 Dec 2026): a system refund of an App Store purchase
--    (MOD-06's badge not approved) is recorded `pending` at once, marked as guided: Apple refunds
--    it, the member is guided to Apple, and no provider is called; RevenueCat's store refund event
--    settles the same row. Such a row that never settles stays `pending`, with no expiry (TRX-308).
--    A19 and A20 tell it from a refund we are processing by this flag.
-- 3. `refunds.submitted_at` and `refunds.attention` (reviewer and coordinator, 14 Dec 2026): before
--    a provider is asked to refund, `billing.sync` commits `submitted_at`, in its own transaction.
--    A refund is never asked for twice: once that marker is set, a retry looks the refund up at
--    the provider instead, and when the lookup cannot answer for certain the row waits for an
--    admin, with the reason in `attention` (A19, A20), and nothing more is sent.
-- 4. `billing.disputes_sync`: the hourly poll of Flutterwave's chargebacks (MOD-10-API-08b, P-0520;
--    GAP-MOD10-63). Flutterwave documents no chargeback webhook, so the job lists them.
--
-- Run notes
--   * Additive: three columns, a function, a trigger and a job row. Safe on a live database; re-running changes
--     nothing.
--   * Down: drop the trigger, the function and the columns; delete the job row.

CREATE OR REPLACE FUNCTION refund_amount_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_paid   int;
  v_status transaction_status_t;
  v_taken  bigint;
BEGIN
  -- Only a refund that holds money counts; cancelling or failing one frees its amount.
  IF NEW.status NOT IN ('pending_approval', 'pending', 'processing', 'succeeded') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('pending_approval', 'pending', 'processing', 'succeeded')
     AND NEW.amount_usd_cents = OLD.amount_usd_cents AND NEW.transaction_id = OLD.transaction_id THEN
    RETURN NEW;                                                    -- status progress only
  END IF;
  SELECT amount_usd_cents, status INTO v_paid, v_status
    FROM transactions WHERE id = NEW.transaction_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'refund of an unknown transaction' USING ERRCODE = '23503';
  END IF;
  -- A repeat of a refund already stored (its idempotency key or provider id): the insert's own
  -- ON CONFLICT, or the unique constraint, decides it, as a BEFORE trigger runs ahead of both.
  -- Looked for after the lock, so a concurrent first insert has committed and is seen.
  IF TG_OP = 'INSERT' AND EXISTS (
       SELECT 1 FROM refunds r
        WHERE (NEW.idempotency_key IS NOT NULL AND r.idempotency_key = NEW.idempotency_key)
           OR (NEW.provider_refund_id IS NOT NULL AND r.provider_refund_id = NEW.provider_refund_id)) THEN
    RETURN NEW;
  END IF;
  IF v_status NOT IN ('succeeded', 'partially_refunded') THEN
    RAISE EXCEPTION 'only a paid transaction is refunded (it is %)', v_status USING ERRCODE = '23514';
  END IF;
  SELECT coalesce(sum(amount_usd_cents), 0) INTO v_taken
    FROM refunds
   WHERE transaction_id = NEW.transaction_id AND id <> NEW.id
     AND status IN ('pending_approval', 'pending', 'processing', 'succeeded');
  IF v_taken + NEW.amount_usd_cents > v_paid THEN
    RAISE EXCEPTION 'rule 15: refunds of % cents would pass the % cents paid', v_taken + NEW.amount_usd_cents, v_paid
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION refund_amount_guard() FROM PUBLIC;
COMMENT ON FUNCTION refund_amount_guard() IS 'MOD-10 rule 15 (P-0519, TRX-308): a refund never exceeds the transaction amount less the refunds pending approval, pending, processing or succeeded; the paid transaction row is locked so concurrent refunds are decided in turn. Beside refund_approval_guard() (rule 14).';

ALTER TABLE refunds ADD COLUMN IF NOT EXISTS store_guided boolean NOT NULL DEFAULT false;
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS submitted_at timestamptz;
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS attention text;
COMMENT ON COLUMN refunds.submitted_at IS 'MOD-10 (P-0519, TRX-308): when the provider was first asked to refund; committed before the call, so a retry looks the refund up and never asks again.';
COMMENT ON COLUMN refunds.attention IS 'MOD-10 (P-0519, TRX-308): why this refund waits for an admin (the provider''s answer was lost or unclear); null otherwise. Nothing more is sent while it is set.';
COMMENT ON COLUMN refunds.store_guided IS 'MOD-10 (P-0519, TRX-308): an App Store refund the member asks Apple for (rule 13): recorded pending with no provider call, settled by the store refund event; never expires.';

DROP TRIGGER IF EXISTS trg_refund_amount ON refunds;
CREATE TRIGGER trg_refund_amount BEFORE INSERT OR UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION refund_amount_guard();

INSERT INTO worker_jobs (name, schedule, cron, description, module, run_now_allowed, is_destructive, source_ref)
VALUES ('billing.disputes_sync', 'hourly (lists Flutterwave chargebacks)', '35 * * * *',
        'Copy Flutterwave chargebacks into disputes', 'A20', true, false, 'MOD-10 plan §4.2; GAP-MOD10-63')
ON CONFLICT (name) DO NOTHING;

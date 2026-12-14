import {
  FlutterwaveQueryError,
  FlutterwaveUnavailableError,
  RevenueCatQueryError,
  RevenueCatUnavailableError,
  type FlutterwaveClient,
  type FlutterwaveRefunds,
  type RefundState,
  type RevenueCatRefunds,
} from '@1minitman/billing';
import type postgres from 'postgres';
import { queueStop } from './flutterwave-sync';

// `billing.sync` for refunds (MOD-10-API-08a, P-0519; rules 13–15; TRX-308). The API writes only the
// refund request (an approved admin refund, through its approval executor; or a system refund,
// through the port) and a `refund:<id>` hand-off; this file does the rest, once per refund:
// re-verify the payment with the provider, ask the provider to refund it, and settle the ledger and
// the member's access. Flutterwave pays a refund back over days, so a refund it has not finished
// is asked about again by a deferred `refund-check:` event (GAP-MOD10-62). Google Play refunds go
// through RevenueCat, which refunds and revokes at once (GAP-MOD10-61). The App Store is never
// refunded by us (rule 13): such a request cannot reach here, and fails if it does.

type Tx = postgres.TransactionSql;

export interface RefundDeps {
  /** Flutterwave, to re-verify a web payment; null while `FLUTTERWAVE_SECRET_KEY` is unset. */
  flutterwave: FlutterwaveClient | null;
  flutterwaveRefunds: FlutterwaveRefunds | null;
  /** RevenueCat's Google Play refunds; null while `REVENUECAT_SECRET_API_KEY` is unset. */
  revenueCatRefunds: RevenueCatRefunds | null;
}

/** A stored refund hand-off: the request (`refund`) or a later look at it (`refund-check`). */
export interface StoredRefundEvent {
  source: 'refund' | 'refund-check';
  data?: { refund_id?: unknown };
}

export const isRefundEvent = (payload: unknown): payload is StoredRefundEvent => {
  const source = (payload as { source?: unknown } | null)?.source;
  return source === 'refund' || source === 'refund-check';
};

/** How long to wait before asking about a refund again: an hour, then every six. */
const nextCheck = (attempts: number) => (attempts <= 1 ? '1 hour' : '6 hours');

/** Flutterwave pays back in 3–15 working days; a refund still unanswered after this has failed. */
const GIVE_UP_DAYS = 45;

interface HeldRefund {
  id: string;
  public_ref: string;
  status: string;
  amount: number;
  access_action: string | null;
  provider_refund_id: string | null;
  attempts: number;
  old: boolean;
  transaction_id: string;
  provider: string;
  provider_transaction_id: string | null;
  idempotency_key: string;
  paid: number;
  user_id: string;
  subscription_id: string | null;
}

const held = async (tx: Tx, refundId: unknown): Promise<HeldRefund | null> => {
  if (typeof refundId !== 'string' || !/^[0-9a-f-]{36}$/i.test(refundId)) return null;
  const [row] = await tx<HeldRefund[]>`
    SELECT r.id::text AS id, r.public_ref, r.status, r.amount_usd_cents::int AS amount,
           r.access_action, r.provider_refund_id, r.attempts::int AS attempts,
           r.created_at < now() - make_interval(days => ${GIVE_UP_DAYS}) AS old,
           t.id::text AS transaction_id, t.provider::text AS provider, t.provider_transaction_id,
           t.idempotency_key, t.amount_usd_cents::int AS paid, t.user_id::text AS user_id,
           t.subscription_id::text AS subscription_id
      FROM refunds r JOIN transactions t ON t.id = r.transaction_id
     WHERE r.id = ${refundId}::uuid
     FOR UPDATE OF r`;
  return row ?? null;
};

/** A provider refusal (4xx) ends the refund as failed; anything else is retried. */
const refused = (error: unknown) => {
  const status =
    error instanceof FlutterwaveQueryError || error instanceof RevenueCatQueryError
      ? error.status
      : null;
  return status !== null && status >= 400 && status < 500 ? status : null;
};

const fail = async (tx: Tx, refund: HeldRefund, message: string) => {
  await tx`
    UPDATE refunds SET status = 'failed', failure_message = ${message.slice(0, 200)},
           attempts = attempts + 1, completed_at = now()
     WHERE id = ${refund.id}::uuid`;
};

const checkLater = async (tx: Tx, refund: HeldRefund, attempts: number) => {
  await tx`
    INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, received_at)
    VALUES ('flutterwave', ${`refund-check:${refund.id}:${attempts}`}, 'refund.check', true,
            ${JSON.stringify({ source: 'refund-check', data: { refund_id: refund.id } })}::jsonb,
            now() + ${nextCheck(attempts)}::interval)
    ON CONFLICT (provider, event_id) DO NOTHING`;
};

/**
 * The refund is done: the ledger and the member's access follow (rule 4: grants only through the
 * entitlement service). `access_action` (gap 65: `revoke_now` for a plan, `not_applicable` for the
 * badge, by default): `revoke_now` ends the plan now; `keep_until_period_end` lets it run out.
 */
const settle = async (tx: Tx, refund: HeldRefund) => {
  await tx`
    UPDATE refunds SET status = 'succeeded', completed_at = now() WHERE id = ${refund.id}::uuid`;
  const [sum] = await tx<{ back: number }[]>`
    SELECT coalesce(sum(amount_usd_cents), 0)::int AS back FROM refunds
     WHERE transaction_id = ${refund.transaction_id}::uuid AND status = 'succeeded'`;
  await tx`
    UPDATE transactions
       SET status = ${sum!.back >= refund.paid ? 'refunded' : 'partially_refunded'},
           fulfilment_pending_at = NULL
     WHERE id = ${refund.transaction_id}::uuid`;
  if (!refund.subscription_id || refund.access_action === 'not_applicable') return;
  const [sub] = await tx<{ id: string; plan: string; provider_subscription_id: string | null }[]>`
    SELECT id::text AS id, plan_code::text AS plan, provider_subscription_id FROM subscriptions
     WHERE id = ${refund.subscription_id}::uuid FOR UPDATE`;
  if (!sub) return;
  if (refund.access_action === 'keep_until_period_end') {
    await tx`
      UPDATE subscriptions SET cancel_at_period_end = true, latest_event_at = now()
       WHERE id = ${sub.id}::uuid`;
  } else {
    const grants = await tx<{ id: string }[]>`
      SELECT id::text AS id FROM entitlement_grants
       WHERE source = 'subscription' AND source_id = ${sub.id}::uuid AND revoked_at IS NULL`;
    for (const grant of grants) {
      await tx`SELECT revoke_entitlement(${grant.id}::uuid, ${`refund:${refund.public_ref}`}::text)`;
    }
    await tx`
      UPDATE subscriptions SET status = 'refunded', cancel_at_period_end = true,
             latest_event_at = now()
       WHERE id = ${sub.id}::uuid`;
  }
  await tx`
    INSERT INTO subscription_events (subscription_id, event, from_plan, occurred_at, details)
    VALUES (${sub.id}::uuid, 'refunded', ${sub.plan}, now(),
            ${JSON.stringify({ refund: refund.public_ref, access_action: refund.access_action })}::jsonb)`;
  // A web plan stops renewing at Flutterwave too (Google Play's refund revokes it in the store).
  if (refund.provider === 'flutterwave') {
    await queueStop(tx, sub.provider_subscription_id, refund.user_id, null);
  }
};

/** Re-verify a web payment before money moves back (rule 3): still paid, for this amount. */
const stillPaid = async (client: FlutterwaveClient, refund: HeldRefund) => {
  const txRef = refund.idempotency_key.replace(/^flutterwave:/, '');
  const verified = await client.verifyByReference(txRef);
  return (
    verified !== null &&
    verified.status === 'successful' &&
    verified.id === refund.provider_transaction_id &&
    verified.txRef === txRef
  );
};

const record = async (tx: Tx, refund: HeldRefund, providerId: string, state: RefundState) => {
  await tx`
    UPDATE refunds SET provider_refund_id = ${providerId}, attempts = attempts + 1,
           status = ${state === 'pending' ? 'processing' : state}
     WHERE id = ${refund.id}::uuid`;
  if (state === 'succeeded') await settle(tx, refund);
  if (state === 'pending') await checkLater(tx, refund, refund.attempts + 1);
};

/** Applies one refund event; answers the member it concerned, or null when nothing was due. */
export const applyRefund = async (
  tx: Tx,
  deps: RefundDeps,
  event: StoredRefundEvent,
): Promise<string | null> => {
  const refund = await held(tx, event.data?.refund_id);
  if (!refund) return null;
  if (event.source === 'refund-check') {
    if (refund.status !== 'processing' || !refund.provider_refund_id) return null;
    if (!deps.flutterwaveRefunds) throw new FlutterwaveUnavailableError('not configured');
    const state = await deps.flutterwaveRefunds.refundState(refund.provider_refund_id);
    if (state === null) {
      await fail(tx, refund, 'provider_has_no_refund');
    } else if (state === 'pending') {
      if (refund.old) await fail(tx, refund, 'provider_no_answer');
      else {
        await tx`UPDATE refunds SET attempts = attempts + 1 WHERE id = ${refund.id}::uuid`;
        await checkLater(tx, refund, refund.attempts + 1);
      }
    } else if (state === 'failed') {
      await fail(tx, refund, 'provider_failed');
    } else {
      await settle(tx, refund);
    }
    return refund.user_id;
  }
  // Applied already, or cancelled.
  if (refund.status !== 'pending') return null;
  try {
    if (refund.provider === 'flutterwave') {
      if (!deps.flutterwave || !deps.flutterwaveRefunds) {
        throw new FlutterwaveUnavailableError('not configured');
      }
      if (!(await stillPaid(deps.flutterwave, refund))) {
        await fail(tx, refund, 'not_in_provider_state');
        return refund.user_id;
      }
      const { refundId, state } = await deps.flutterwaveRefunds.refund({
        flutterwaveTransactionId: refund.provider_transaction_id ?? '',
        amountUsdCents: refund.amount,
        comment: refund.public_ref,
      });
      await record(tx, refund, refundId, state);
    } else if (refund.provider === 'google_play') {
      if (!deps.revenueCatRefunds) throw new RevenueCatUnavailableError('not configured');
      // RevenueCat refunds and revokes the store transaction at once (rule 13; GAP-MOD10-61).
      await deps.revenueCatRefunds.refundGooglePurchase(
        refund.user_id,
        refund.provider_transaction_id ?? '',
      );
      await record(tx, refund, `revenuecat:${refund.provider_transaction_id}`, 'succeeded');
    } else {
      // Rule 13: the App Store refunds, never us; and no other provider is ours to refund.
      await fail(tx, refund, 'store_billed');
    }
  } catch (error) {
    const status = refused(error);
    if (status === null) throw error;
    await fail(tx, refund, `provider_refused_${status}`);
  }
  return refund.user_id;
};

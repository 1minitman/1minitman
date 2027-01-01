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
import { flutterwaveRefundKey, googleRefundKey } from './vendor-calls';
import { outsideTransaction, type Database } from '@1minitman/db';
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
  /** For the submitted marker, committed on its own connection before a provider is asked. */
  database: Database;
  /** Flutterwave, to re-verify a web payment; null while `FLUTTERWAVE_SECRET_KEY` is unset. */
  flutterwave: FlutterwaveClient | null;
  flutterwaveRefunds: FlutterwaveRefunds | null;
  /** RevenueCat's Google Play refunds; null while `REVENUECAT_SECRET_API_KEY` is unset. */
  revenueCatRefunds: RevenueCatRefunds | null;
  /**
   * P-1407 (TRX-1182): whether this run itself made the refund call with this memo key
   * (`vendor-calls.ts`). billing.sync makes the call between two attempts, after the marker is
   * committed, so the attempt that records it finds `submitted_at` set: its own call, not a lost
   * answer. Absent, every marked refund is a lost answer, as before.
   */
  madeThisRun?: (key: string) => boolean;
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
export const GIVE_UP_DAYS = 45;
/**
 * P-1008 (TRX-784, GAP-MOD10-62): `billing.refund_give_up_days` (7..180, migration 0290), read in
 * the same query; a value missing, not whole or out of bounds reads as GIVE_UP_DAYS.
 */
export const REFUND_GIVE_UP_SETTING = {
  key: 'billing.refund_give_up_days',
  fallback: GIVE_UP_DAYS,
  min: 7,
  max: 180,
} as const;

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

/**
 * The refund and its payment; locked unless `lock` is false (a request is read unlocked: its
 * marker is written on another connection, and the conditional marker keeps two runs apart).
 */
const held = async (tx: Tx, refundId: unknown, lock = true): Promise<HeldRefund | null> => {
  if (typeof refundId !== 'string' || !/^[0-9a-f-]{36}$/i.test(refundId)) return null;
  const [row] = await tx<HeldRefund[]>`
    SELECT r.id::text AS id, r.public_ref, r.status, r.amount_usd_cents::int AS amount,
           r.access_action, r.provider_refund_id, r.attempts::int AS attempts,
           r.created_at < now() - make_interval(days => coalesce(
             (SELECT (c.value #>> '{}')::int FROM remote_config c
               WHERE c.key = ${REFUND_GIVE_UP_SETTING.key}
                 AND jsonb_typeof(c.value) = 'number'
                 AND (c.value #>> '{}') ~ '^[0-9]{1,6}$'
                 AND (c.value #>> '{}')::int
                     BETWEEN ${REFUND_GIVE_UP_SETTING.min} AND ${REFUND_GIVE_UP_SETTING.max}),
             ${GIVE_UP_DAYS})) AS old,
           t.id::text AS transaction_id, t.provider::text AS provider, t.provider_transaction_id,
           t.idempotency_key, t.amount_usd_cents::int AS paid, t.user_id::text AS user_id,
           t.subscription_id::text AS subscription_id
      FROM refunds r JOIN transactions t ON t.id = r.transaction_id
     WHERE r.id = ${refundId}::uuid
     ${lock ? tx`FOR UPDATE OF r` : tx``}`;
  return row ?? null;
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

/** The refund waits for an admin (A19, A20): its provider answer was lost or unclear. */
const attend = async (tx: Tx, refundId: string, reason: string) => {
  await tx`UPDATE refunds SET attention = ${reason} WHERE id = ${refundId}::uuid`;
};

/** A provider refusal (4xx) is certain; anything else (a timeout, a 5xx) is not. */
const statusOf = (error: unknown) =>
  error instanceof FlutterwaveQueryError || error instanceof RevenueCatQueryError
    ? error.status
    : null;

interface Pending {
  status: string;
  submitted: string | null;
  attention: string | null;
}

/**
 * Applies one refund event; answers the member it concerned, or null when nothing was due.
 *
 * A refund is asked of the provider at most once (reviewer and coordinator, 14 Dec 2026): before
 * the call, `submitted_at` is committed on its own connection, so a lost answer cannot roll it
 * back. A clear answer is recorded; a refusal (4xx) fails the refund and frees its amount. Once the
 * marker is set, a retry never asks again: it looks the refund up (Flutterwave, by our reference),
 * and when the lookup cannot answer for certain the refund waits for an admin (`attention`).
 */
export const applyRefund = async (
  tx: Tx,
  deps: RefundDeps,
  event: StoredRefundEvent,
): Promise<string | null> => {
  if (event.source === 'refund-check') return checkRefund(tx, deps, event);
  const refundId = event.data?.refund_id;
  if (typeof refundId !== 'string' || !/^[0-9a-f-]{36}$/i.test(refundId)) return null;
  const [now] = await tx<Pending[]>`
    SELECT status, submitted_at::text AS submitted, attention FROM refunds
     WHERE id = ${refundId}::uuid`;
  // Applied already, cancelled, or waiting for an admin.
  if (!now || now.status !== 'pending' || now.attention) return null;
  const before = await held(tx, refundId, false);
  if (!before) return null;

  if (before.provider === 'flutterwave') {
    if (!deps.flutterwave || !deps.flutterwaveRefunds) {
      throw new FlutterwaveUnavailableError('not configured');
    }
    const input = {
      flutterwaveTransactionId: before.provider_transaction_id ?? '',
      amountUsdCents: before.amount,
      comment: before.public_ref,
    };
    const mine =
      now.submitted !== null && (deps.madeThisRun?.(flutterwaveRefundKey(input)) ?? false);
    if (now.submitted && !mine) return lookUp(tx, deps.flutterwaveRefunds, before, now.submitted);
    if (!mine) {
      if (!(await stillPaid(deps.flutterwave, before))) {
        await fail(tx, before, 'not_in_provider_state');
        return before.user_id;
      }
      if (!(await mark(deps, refundId))) return null;
    }
    try {
      const { refundId: providerId, state } = await deps.flutterwaveRefunds.refund(input);
      await record(tx, before, providerId, state);
    } catch (error) {
      const status = statusOf(error);
      if (status !== null && status >= 400 && status < 500) {
        await fail(tx, before, `provider_refused_${status}`);
      } else if (status !== null && status >= 200 && status < 300) {
        // Flutterwave answered yes without a readable refund: never asked again.
        await attend(tx, refundId, 'provider_answer_unreadable');
      } else {
        // Lost (a timeout, a 5xx): the marker stays; the retry looks it up.
        throw error;
      }
    }
    return before.user_id;
  }

  if (before.provider === 'google_play') {
    if (!deps.revenueCatRefunds) throw new RevenueCatUnavailableError('not configured');
    const storeTransaction = before.provider_transaction_id ?? '';
    const mine =
      now.submitted !== null &&
      (deps.madeThisRun?.(googleRefundKey(before.user_id, storeTransaction)) ?? false);
    // RevenueCat answers no lookup for a refund: a lost answer waits for an admin.
    if (now.submitted && !mine) {
      await attend(tx, refundId, 'provider_answer_lost');
      return before.user_id;
    }
    if (!mine && !(await mark(deps, refundId))) return null;
    try {
      // RevenueCat refunds and revokes the store transaction at once (rule 13; GAP-MOD10-61).
      await deps.revenueCatRefunds.refundGooglePurchase(before.user_id, storeTransaction);
      await record(tx, before, `revenuecat:${before.provider_transaction_id}`, 'succeeded');
    } catch (error) {
      const status = statusOf(error);
      if (status !== null && status >= 400 && status < 500) {
        await fail(tx, before, `provider_refused_${status}`);
      } else {
        throw error;
      }
    }
    return before.user_id;
  }

  // Rule 13: the App Store refunds, never us; and no other provider is ours to refund.
  await fail(tx, before, 'store_billed');
  return before.user_id;
};

/**
 * Commits `submitted_at` on its own connection before the provider is asked; false when another
 * run marked it first (that run asks).
 *
 * P-1405 (TRX-1180): billing.sync replays an attempt when it meets a vendor call it has not made
 * yet (`vendor-calls.ts`), and this marker is committed outside the attempt's transaction, so a
 * replay cannot undo it. Every vendor read of a refund comes before `mark` (the re-verify), and
 * nothing is read between `mark` and the refund call: a read there would roll the attempt back
 * with the marker set, and the replay would take the lost-answer path without ever asking.
 * P-1407 (TRX-1182): the refund call itself is made between two attempts, after the marker; the
 * attempt that records it knows it as this run's own (`madeThisRun`), never as a lost answer.
 * `refund-sync.integration.test.ts` pins the order.
 * P-1411 (TRX-1186): the one write on a second connection while the attempt holds its own, on
 * purpose (`outsideTransaction`); it needs a free connection of the worker pool meanwhile.
 */
const mark = async (deps: RefundDeps, refundId: string) => {
  const [marked] = await outsideTransaction(
    () => deps.database.sql<{ id: string }[]>`
    UPDATE refunds SET submitted_at = now()
     WHERE id = ${refundId}::uuid AND status = 'pending' AND submitted_at IS NULL
       AND attention IS NULL
    RETURNING id::text AS id`,
  );
  return marked !== undefined;
};

/** A retry of a request whose answer was lost: found and recorded, or left to an admin. */
const lookUp = async (
  tx: Tx,
  refunds: FlutterwaveRefunds,
  refund: HeldRefund,
  submitted: string,
): Promise<string> => {
  const from = new Date(new Date(submitted).getTime() - 86_400_000).toISOString().slice(0, 10);
  try {
    const found = await refunds.findRefund({
      flutterwaveTransactionId: refund.provider_transaction_id ?? '',
      reference: refund.public_ref,
      from,
    });
    if (found) await record(tx, refund, found.refundId, found.state);
    else await attend(tx, refund.id, 'provider_answer_lost');
  } catch (error) {
    const status = statusOf(error);
    if (status !== null && status >= 400 && status < 500) {
      await attend(tx, refund.id, 'provider_lookup_refused');
    } else {
      throw error;
    }
  }
  return refund.user_id;
};

/**
 * P-1340 (TRX-1115): a refund that failed, or that waits for an admin (`attention`: an answer
 * lost or unreadable, a lookup refused, or none after `billing.refund_give_up_days`), is raised
 * once as `job.failed` (`billing.sync`, `refund:<id>`, `item_stuck`) after its event commits; the
 * notice's dedupe key keeps it to one per refund, however often its events run or are retried.
 * Answers the refund's id when it is in such a state, else null.
 */
export const refundToAlert = async (sql: Database['sql'], refundId: unknown) => {
  if (typeof refundId !== 'string' || !/^[0-9a-f-]{36}$/i.test(refundId)) return null;
  const [row] = await sql<{ id: string }[]>`
    SELECT id::text AS id FROM refunds
     WHERE id = ${refundId}::uuid AND (status = 'failed' OR attention IS NOT NULL)`;
  return row?.id ?? null;
};

/** The `job.failed` id of a refund's notice (P-1340). */
export const refundAlertId = (refundId: string) => `refund:${refundId}`;

/** A later look at a refund Flutterwave has not finished. */
const checkRefund = async (
  tx: Tx,
  deps: RefundDeps,
  event: StoredRefundEvent,
): Promise<string | null> => {
  const refund = await held(tx, event.data?.refund_id);
  if (!refund || refund.status !== 'processing' || !refund.provider_refund_id) return null;
  if (!deps.flutterwaveRefunds) throw new FlutterwaveUnavailableError('not configured');
  const state = await deps.flutterwaveRefunds.refundState(refund.provider_refund_id);
  if (state === null) {
    // Flutterwave no longer shows it: never failed (which would free the amount), left to an admin.
    await attend(tx, refund.id, 'provider_has_no_refund');
  } else if (state === 'pending') {
    if (refund.old) await attend(tx, refund.id, 'provider_no_answer');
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
};

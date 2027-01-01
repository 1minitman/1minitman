import { isInternalEventId, type Database } from '@1minitman/db';
import type postgres from 'postgres';
import type { FailureNotifier } from '../platform/failure-notifier';
import { errorLabel, type Logger } from '../platform/logger';
import { applyFlutterwave, type StoredFlutterwaveEvent } from './flutterwave-sync';
import { applyDisputeDecision, isDisputeEvent } from './dispute-decision';
import {
  applyRefund,
  isRefundEvent,
  refundAlertId,
  refundToAlert,
  type RefundDeps,
} from './refund-sync';
import { applyWaitingCredits } from './credits';
import type { BillingEventLock } from './billing-event-lock';
import {
  memoChargebacks,
  memoFlutterwave,
  memoFlutterwaveRefunds,
  memoRevenueCat,
  memoRevenueCatRefunds,
  memoSubscriptionControl,
  callName,
  NeedVendorCall,
  VendorCalls,
} from './vendor-calls';
import { applyTrialStart, isTrialStart } from './trial-sync';
import { BillingSyncRefusal, memberOf, termsAcceptedAt } from './sync-common';
import {
  FlutterwaveUnavailableError,
  eventOf,
  LIVE_STATUSES,
  pausedOf,
  RevenueCatUnavailableError,
  statusOf,
  transactionKindOf,
  type FlutterwaveClient,
  type FlutterwaveEnvironment,
  type FlutterwaveSubscriptionControl,
  type ProviderSubscriber,
  type RevenueCatClient,
  type FlutterwaveChargebacks,
  trialIdentityKey,
  type TrialIdentitySettings,
} from '@1minitman/billing';

// `billing.sync` for RevenueCat (MOD-10-API-03, P-0508; plan §4.2, §4.3 rules 1, 3, 4, 5, 13;
// TRX-296; GAP-MOD10-26..29). Each stored event still `received` is claimed (oldest first, SKIP
// LOCKED), the subscriber is re-read from RevenueCat, and one transaction writes the subscription,
// its event, the money row and the grants. Grants change only through `grant_entitlement` and
// `revoke_entitlement` (0115), which refresh the role themselves. After the commit the member's
// cache is cleared and `entitlements.changed` is published (`notify`). Since P-1405 and P-1407
// (TRX-1180, TRX-1182) every vendor call, read or write, is made between two attempts with no
// transaction open, and the attempt that commits re-reads the database (`vendor-calls.ts`).

/** Events considered per run. */
export const BILLING_SYNC_BATCH = 50;

type Tx = postgres.TransactionSql;

export interface BillingSyncDeps {
  database: Database;
  revenueCat: RevenueCatClient;
  /** Absent or null while `FLUTTERWAVE_SECRET_KEY` is unset: Flutterwave events wait. */
  flutterwave?: FlutterwaveClient | null;
  /** Re-activation for a suspension's resume (P-0522); absent, a resume waits. */
  subscriptionControl?: FlutterwaveSubscriptionControl | null;
  /** Which Flutterwave environment this deployment accepts payments from. */
  deployment?: FlutterwaveEnvironment;
  /** The refund calls (P-0519); absent or null while their secret key is unset. */
  refunds?: Omit<RefundDeps, 'flutterwave' | 'database'>;
  /** Flutterwave's chargebacks, for an admin's dispute decision (P-0520); null without the key. */
  chargebacks?: FlutterwaveChargebacks | null;
  /**
   * P-1405 (TRX-1180): the run's event locks, on a direct connection, held while an event's vendor
   * reads are made outside its transaction.
   */
  eventLock: BillingEventLock;
  logger: Logger;
  /** After the commit: clears `ent:{member}` and publishes `entitlements.changed`. */
  notify(memberId: string): Promise<void>;
  /**
   * The trial identity key's settings (P-0513, TRX-300 keyed). Absent or null: no key, so a store
   * trial is recorded with the flag `identity_unavailable` (never an unkeyed key by accident).
   */
  trialIdentity?: TrialIdentitySettings | null;
  /**
   * P-1329 (TRX-1103): told once per member when their waiting credits could not be applied (the
   * paid plan is applied all the same). P-1340 (TRX-1115): raises `job.failed` once for a refund
   * that failed or waits for an admin (it still shows on A20). Absent, nothing is raised.
   */
  notifier?: FailureNotifier;
}

export interface BillingSyncOutcome {
  processed: number;
  failed: number;
  /** No secret key: the run stopped and the events wait as `received`. */
  waiting: boolean;
  /**
   * P-1039 (TRX-815): members whose entitlement signal still failed after its retry (each logged
   * with its event's id). Absent when every signal went out.
   */
  notifyFailed?: number;
  /**
   * P-1407 (TRX-1182): events whose state changed after this run's vendor write for them, applied
   * on the new state (each logged, and noted in its `attempt_log`). Absent when there were none.
   */
  stateChangedAfterWrite?: number;
}

/**
 * P-1407 (TRX-1182; coordinator, 1 Jan 2027): more than this many events in a rolling 24 hours whose
 * state changed after a vendor write raise one `job.failed` a day. A few are two requests for one
 * member crossing (a cancel and an admin's resume); more means two event streams are fighting over
 * a member. A named constant, as the dispute pack's N = 5: not admin-tuned unless someone asks.
 */
export const STATE_CONFLICTS_ALERT_PER_DAY = 3;
const STATE_CHANGED = 'state_changed_after_write';

/** The webhook body's event, as RevenueCat sends it. */
interface RcEvent {
  type: string;
  app_user_id?: string;
  product_id?: string;
  new_product_id?: string;
  transaction_id?: string;
  original_transaction_id?: string;
  store?: string;
  environment?: string;
}

const STORES: Record<string, 'app_store' | 'google_play'> = {
  APP_STORE: 'app_store',
  PLAY_STORE: 'google_play',
};

interface PriceRow {
  price_id: string;
  product_id: number;
  kind: string;
  plan_code: 'premium' | 'gold' | null;
  amount_usd_cents: number;
  rank: number | null;
}

interface SubscriptionRow {
  id: string;
  user_id: string;
  plan_code: 'premium' | 'gold';
  status: string;
}

/** The current price of a store product (GAP-MOD10-12: the ids are the owner's to load). */
const priceOf = async (
  tx: Tx,
  provider: 'app_store' | 'google_play',
  storeProductId: string | undefined,
): Promise<PriceRow> => {
  if (!storeProductId) throw new BillingSyncRefusal('unknown_product');
  const [row] = await tx<PriceRow[]>`
    SELECT p.id::text AS price_id, p.product_id, pr.kind::text AS kind,
           pr.plan_code::text AS plan_code, p.amount_usd_cents::int AS amount_usd_cents,
           pl.rank::int AS rank
      FROM prices p
      JOIN products pr ON pr.id = p.product_id
      LEFT JOIN plans pl ON pl.code = pr.plan_code
     WHERE p.provider = ${provider} AND p.provider_product_id = ${storeProductId}
       AND p.is_active AND p.valid_to IS NULL
     ORDER BY p.version DESC LIMIT 1`;
  if (!row) throw new BillingSyncRefusal('unknown_product');
  return row;
};

const graceDays = async (tx: Tx): Promise<number> => {
  const [row] = await tx<{ days: number | null }[]>`
    SELECT (value #>> '{}')::int AS days FROM remote_config WHERE key = 'billing.grace_days'`;
  return row?.days ?? 7;
};

const environmentOf = (sandbox: boolean) => (sandbox ? 'sandbox' : 'production');

/**
 * P-1036 (TRX-812): whether a store purchase may grant in this deployment. Production records a
 * sandbox purchase (TestFlight, a licence tester) and grants nothing for it; staging grants both.
 */
const grantsIn =
  (deps: Pick<BillingSyncDeps, 'deployment'>) =>
  (state: { sandbox: boolean }): boolean =>
    !(state.sandbox && deps.deployment === 'production');

/** Rule 1 and GAP-MOD10-29: a Black Badge is a one-off purchase, recorded and marked to fulfil. */
const recordPurchase = async (
  tx: Tx,
  member: string,
  provider: 'app_store' | 'google_play',
  event: RcEvent,
  subscriber: ProviderSubscriber,
): Promise<void> => {
  const price = await priceOf(tx, provider, event.product_id);
  if (price.kind !== 'one_off') {
    throw new BillingSyncRefusal('not_a_one_off_product');
  }
  const purchase = (subscriber.purchases[event.product_id ?? ''] ?? []).find(
    (p) => p.storeTransactionId === event.transaction_id,
  );
  if (!purchase) throw new BillingSyncRefusal('not_in_provider_state');
  await tx`
    INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                              idempotency_key, kind, status, amount_usd_cents, payment_method,
                              occurred_at, environment, fulfilment_pending_at, terms_document_id)
    VALUES (${member}::uuid, ${price.product_id}, ${price.price_id}::uuid, ${provider},
            ${purchase.storeTransactionId}, ${`revenuecat:${purchase.storeTransactionId}`},
            'purchase', 'succeeded', ${price.amount_usd_cents}, 'store',
            ${purchase.purchasedAt}::timestamptz, ${environmentOf(purchase.sandbox)}, now(),
            -- P-0535: the terms accepted; a store purchase brings no device, country or 3-DS.
            ${termsAcceptedAt(tx, member, purchase.purchasedAt)})
    ON CONFLICT (provider, provider_transaction_id) DO NOTHING`;
};

/** Revokes every live subscription or trial grant of a subscription. */
const revokeAll = async (tx: Tx, subscriptionId: string, reason: string) => {
  const live = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM entitlement_grants
     WHERE source_id = ${subscriptionId}::uuid AND source IN ('subscription', 'trial')
       AND revoked_at IS NULL`;
  for (const grant of live) {
    await tx`SELECT revoke_entitlement(${grant.id}::uuid, ${reason}::text)`;
  }
};

/**
 * Until when access lasts: the period's end, or in grace (rule 9) the later of that and the end of
 * grace, so a billing issue never shortens access and one after expiry extends it.
 */
export const endOfAccess = (
  status: string,
  expiresAt: string | null,
  graceEnds: string | null,
): string | null => {
  if (status !== 'grace' || !graceEnds) return expiresAt;
  if (!expiresAt) return graceEnds;
  return new Date(graceEnds) > new Date(expiresAt) ? graceEnds : expiresAt;
};

/** A subscription event: the provider's record decides the row, the event names what happened. */
const recordSubscription = async (
  tx: Tx,
  member: string,
  provider: 'app_store' | 'google_play',
  webhookId: string,
  event: RcEvent,
  subscriber: ProviderSubscriber,
  now: Date,
  trialIdentity: TrialIdentitySettings | null,
  /** P-1036 (TRX-812): false in production for a sandbox purchase: recorded, never granted. */
  grantsAllowed: (state: { sandbox: boolean }) => boolean = () => true,
): Promise<'applied' | 'charge_not_recorded'> => {
  let outcome: 'applied' | 'charge_not_recorded' = 'applied';
  const productId =
    event.type === 'PRODUCT_CHANGE' && event.new_product_id
      ? event.new_product_id
      : event.product_id;
  const state = subscriber.subscriptions[productId ?? ''];
  if (!state || !state.expiresAt) throw new BillingSyncRefusal('not_in_provider_state');
  const storeSubscriptionId = event.original_transaction_id;
  if (!storeSubscriptionId) throw new BillingSyncRefusal('unreadable_event');
  const price = await priceOf(tx, provider, productId);
  if (!price.plan_code) throw new BillingSyncRefusal('not_a_plan_product');

  const [previous] = await tx<(SubscriptionRow & { rank: number | null })[]>`
    SELECT s.id::text AS id, s.user_id::text AS user_id, s.plan_code::text AS plan_code,
           s.status::text AS status, pl.rank::int AS rank
      FROM subscriptions s JOIN plans pl ON pl.code = s.plan_code
     WHERE s.provider = ${provider} AND s.provider_subscription_id = ${storeSubscriptionId}
     FOR UPDATE OF s`;
  if (previous && previous.user_id !== member) throw new BillingSyncRefusal('member_mismatch');

  // P-1039 (TRX-815): the re-read record says whether it is paused, not the event's type, so a
  // pause event read after the resume never pauses the member.
  const status = statusOf(state, now, pausedOf(state, now));
  const trial = state.periodType === 'trial';
  const graceEnds =
    status === 'grace'
      ? (state.gracePeriodExpiresAt ??
        new Date(now.getTime() + (await graceDays(tx)) * 86_400_000).toISOString())
      : null;
  const downgrade =
    event.type === 'PRODUCT_CHANGE' && (price.rank ?? 0) < (previous?.rank ?? 0) && previous;
  // A downgrade applies at period end (rule 7): the plan stays, the change is scheduled.
  const planNow = downgrade ? previous.plan_code : price.plan_code;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                               original_transaction_id, environment, status, current_period_start,
                               current_period_end, trial_start, trial_end, cancel_at_period_end,
                               cancelled_at, grace_ends_at, scheduled_plan_code,
                               scheduled_change_at, paused_at, paused_reason, lapsed_at,
                               latest_event_at)
    VALUES (${member}::uuid, ${planNow}, ${price.price_id}::uuid, ${provider},
            ${storeSubscriptionId}, ${storeSubscriptionId}, ${environmentOf(state.sandbox)},
            ${status}, ${state.purchasedAt}::timestamptz, ${state.expiresAt}::timestamptz,
            ${trial ? state.purchasedAt : null}::timestamptz,
            ${trial ? state.expiresAt : null}::timestamptz, ${state.unsubscribedAt !== null},
            ${state.unsubscribedAt}::timestamptz, ${graceEnds}::timestamptz,
            ${downgrade ? price.plan_code : null}, ${downgrade ? state.expiresAt : null}::timestamptz,
            ${status === 'paused' ? now.toISOString() : null}::timestamptz,
            ${status === 'paused' ? 'store_pause' : null},
            ${status === 'lapsed' ? now.toISOString() : null}::timestamptz, now())
    ON CONFLICT (provider, provider_subscription_id) DO UPDATE SET
      plan_code = EXCLUDED.plan_code, price_id = EXCLUDED.price_id, status = EXCLUDED.status,
      current_period_start = EXCLUDED.current_period_start,
      current_period_end = EXCLUDED.current_period_end,
      trial_start = COALESCE(subscriptions.trial_start, EXCLUDED.trial_start),
      trial_end = COALESCE(EXCLUDED.trial_end, subscriptions.trial_end),
      cancel_at_period_end = EXCLUDED.cancel_at_period_end,
      cancelled_at = EXCLUDED.cancelled_at, grace_ends_at = EXCLUDED.grace_ends_at,
      scheduled_plan_code = EXCLUDED.scheduled_plan_code,
      scheduled_change_at = EXCLUDED.scheduled_change_at, paused_at = EXCLUDED.paused_at,
      paused_reason = EXCLUDED.paused_reason,
      lapsed_at = COALESCE(subscriptions.lapsed_at, EXCLUDED.lapsed_at),
      latest_event_at = now(), updated_at = now()
    RETURNING id::text AS id`;
  const subscriptionId = row!.id;
  // P-0513 (TRX-300): a store Premium trial is recorded against the person's identity (a used or
  // unknown identity is flagged for A19, never revoked); a renewal after it marks it converted.
  let trialFlag: string | null = null;
  if (trial && planNow === 'premium') {
    // The keyed identity is computed here (the secret never enters the database), from the
    // fingerprint of the member on this very event; it is never logged.
    const [face] = await tx<{ fingerprint: Uint8Array | null }[]>`
      SELECT trial_identity_fingerprint(${member}::uuid, ${webhookId}::uuid) AS fingerprint`;
    const key = trialIdentity ? trialIdentityKey(face?.fingerprint ?? null, trialIdentity) : null;
    const [recorded] = await tx<{ r: string }[]>`
      SELECT record_store_trial(${member}::uuid, ${provider}::payment_provider_t,
                                ${subscriptionId}::uuid, ${state.expiresAt}::timestamptz,
                                ${key}::bytea) AS r`;
    trialFlag = recorded!.r === 'recorded' ? null : recorded!.r;
  } else if (!trial) {
    await tx`
      UPDATE trials SET converted_at = now()
       WHERE subscription_id = ${subscriptionId}::uuid AND converted_at IS NULL`;
  }

  const eventName = eventOf(
    event.type,
    previous,
    { status, rank: price.rank },
    previous?.rank ?? null,
  );
  // P-1305 (TRX-1079; GAP-MOD10-101, coordinator ruling of 21 Dec 2026): a store cannot refuse a
  // Premium or Gold purchase by an unverified member, so it is honoured (granted as usual) and its
  // purchase event flagged for A19's review. Gated features still check verification themselves.
  // Only the first purchase is flagged (never a renewal), on the member's state when it is
  // processed, and the flag stays if the member verifies later (coordinator, 30 Dec 2026). A
  // Black Badge never comes here (`recordPurchase`).
  let reviewFlag: 'verification_required' | null = null;
  if (event.type === 'INITIAL_PURCHASE' && (planNow === 'premium' || planNow === 'gold')) {
    const [who] = await tx<{ verified: boolean }[]>`
      SELECT is_verified AS verified FROM users WHERE id = ${member}::uuid`;
    if (who && !who.verified) reviewFlag = 'verification_required';
  }
  // P-1039 (TRX-815): a refund retried for its charge runs this again; its event is written once.
  await tx`
    INSERT INTO subscription_events (subscription_id, event, from_plan, to_plan, occurred_at,
                                     webhook_event_id, details)
    SELECT ${subscriptionId}::uuid, ${eventName}, ${previous?.plan_code ?? null},
           ${price.plan_code}, now(), ${webhookId}::uuid,
           ${JSON.stringify({ store: provider, environment: environmentOf(state.sandbox), type: event.type, ...(trialFlag ? { trial_flag: trialFlag } : {}), ...(reviewFlag ? { review_flag: reviewFlag } : {}) })}::jsonb
     WHERE NOT EXISTS (SELECT 1 FROM subscription_events
                        WHERE subscription_id = ${subscriptionId}::uuid
                          AND webhook_event_id = ${webhookId}::uuid)`;

  const kind = transactionKindOf(eventName);
  if (kind && event.transaction_id) {
    await tx`
      INSERT INTO transactions (user_id, subscription_id, product_id, price_id, provider,
                                provider_transaction_id, idempotency_key, kind, status,
                                amount_usd_cents, payment_method, environment, terms_document_id)
      VALUES (${member}::uuid, ${subscriptionId}::uuid, ${price.product_id},
              ${price.price_id}::uuid, ${provider}, ${event.transaction_id},
              ${`revenuecat:${event.transaction_id}`}, ${kind}, 'succeeded',
              ${price.amount_usd_cents}, 'store', ${environmentOf(state.sandbox)},
              ${termsAcceptedAt(tx, member, null)})
      ON CONFLICT (provider, provider_transaction_id) DO NOTHING`;
  }

  if (event.type === 'REFUND' && event.transaction_id) {
    // Rule 13: a store refund is mirrored, never issued by us; system refunds need no approval.
    // The refund row first, for what is still unrefunded, then the transaction: rule 15's guard
    // (0125) refunds only a paid transaction, so the order matters (P-0519).
    const [paid] = await tx<{ id: string; remaining: number }[]>`
      SELECT t.id::text AS id,
             (t.amount_usd_cents - coalesce((SELECT sum(r.amount_usd_cents) FROM refunds r
                                              WHERE r.transaction_id = t.id
                                                AND r.status IN ('pending_approval', 'pending',
                                                                 'processing', 'succeeded')), 0))::int AS remaining
        FROM transactions t
       WHERE t.provider = ${provider} AND t.provider_transaction_id = ${event.transaction_id}
         AND t.status IN ('succeeded', 'partially_refunded')
       FOR UPDATE OF t`;
    if (paid) {
      // A guided App Store request (a system refund Apple was to make, P-0519) is settled, not
      // doubled: its row becomes the store refund.
      const [settled] = await tx<{ id: string }[]>`
        UPDATE refunds SET status = 'succeeded', provider_refund_id = ${`revenuecat:${webhookId}`},
               completed_at = now()
         WHERE transaction_id = ${paid.id}::uuid AND store_guided AND status = 'pending'
        RETURNING id::text AS id`;
      if (!settled && paid.remaining > 0) {
        await tx`
          INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, provider_refund_id,
                               initiated_by, completed_at, idempotency_key, access_action)
          VALUES (${paid.id}::uuid, ${paid.remaining}, 'store_refund', 'succeeded',
                  ${`revenuecat:${webhookId}`}, 'system', now(), ${`revenuecat:${webhookId}`},
                  'revoke_now')
          ON CONFLICT (provider_refund_id) DO NOTHING`;
      }
      await tx`UPDATE transactions SET status = 'refunded' WHERE id = ${paid.id}::uuid`;
    } else {
      // P-1039 (TRX-815): the refund came before its charge. It is never dropped: the subscription
      // is written now (access follows the store), and the event is kept for `webhooks.retry`
      // until the charge is recorded; at the attempt cap it is alerted.
      const [known] = await tx<{ id: string }[]>`
        SELECT id::text AS id FROM transactions
         WHERE provider = ${provider} AND provider_transaction_id = ${event.transaction_id}`;
      if (!known) outcome = 'charge_not_recorded';
    }
  }

  // Rule 4: grants only through the entitlement service. A live grant whose plan or end no longer
  // matches the provider (a plan change, or grace extending access past the period) is replaced:
  // the new grant is written first and the stale one revoked after, so the member always holds a
  // live grant and the role never passes through Free (no role_history churn). The service keys a
  // grant on its start, so a replacement for a grant with the same start starts now.
  if (LIVE_STATUSES.has(status) && grantsAllowed(state)) {
    const ends = endOfAccess(status, state.expiresAt, graceEnds);
    const live = await tx<{ id: string; plan: string; starts: string; ends: string | null }[]>`
      SELECT id::text AS id, plan_code::text AS plan, starts_at::text AS starts,
             ends_at::text AS ends
        FROM entitlement_grants
       WHERE source_id = ${subscriptionId}::uuid AND source IN ('subscription', 'trial')
         AND revoked_at IS NULL`;
    const [wanted] = await tx<{ starts: string; ends: string | null }[]>`
      SELECT ${state.purchasedAt}::timestamptz::text AS starts,
             ${ends}::timestamptz::text AS ends`;
    const stale = live.filter(
      (grant) =>
        grant.plan !== planNow || (grant.starts === wanted!.starts && grant.ends !== wanted!.ends),
    );
    const startsNow = stale.some((grant) => grant.starts === wanted!.starts);
    await tx`
      SELECT grant_entitlement(${member}::uuid, ${trial ? 'trial' : 'subscription'}::grant_source_t,
                               ${subscriptionId}::uuid, ${planNow}::plan_t,
                               ${startsNow ? null : state.purchasedAt}::timestamptz,
                               ${ends}::timestamptz,
                               ${`revenuecat:${event.type.toLowerCase()}`}::text)`;
    for (const grant of stale) {
      await tx`SELECT revoke_entitlement(${grant.id}::uuid, ${grant.plan !== planNow ? 'plan_changed' : 'period_changed'}::text)`;
    }
  } else {
    await revokeAll(tx, subscriptionId, `revenuecat:${event.type.toLowerCase()}`);
  }
  return outcome;
};

/** RevenueCat's `store` on a subscriber record (REST v1), in our terms. */
const SUBSCRIBER_STORES: Record<string, 'app_store' | 'google_play'> = {
  app_store: 'app_store',
  play_store: 'google_play',
};

/** What a restore applied and what it left, by refusal code. */
export interface RestoreOutcome {
  restored: number;
  skipped: string[];
}

/**
 * Restore (MOD-10-API-05b, P-0511; plan BL1 "Restore purchases"; TRX-299): the member's whole
 * RevenueCat record, re-read, applied through the same writes as an event. Each store subscription
 * we already hold for that product is refreshed (event `restored`); one we do not hold is left to
 * its webhook, since REST v1 gives no original transaction id to key it on (GAP-MOD10-54). Each
 * store Black Badge purchase is recorded as `NON_RENEWING_PURCHASE` would be. A refusal skips that
 * item only; every refusal is thrown before the item's first write.
 */
export const restoreFromProvider = async (
  tx: Tx,
  member: string,
  webhookId: string,
  subscriber: ProviderSubscriber,
  now: Date,
  // P-0513: a restored trial is recorded under the same once-per-person key as its webhook.
  trialIdentity: TrialIdentitySettings | null = null,
  /** P-1036 (TRX-812): as recordSubscription's. */
  grantsAllowed: (state: { sandbox: boolean }) => boolean = () => true,
): Promise<RestoreOutcome> => {
  const outcome: RestoreOutcome = { restored: 0, skipped: [] };
  const touched = new Set<'app_store' | 'google_play'>();
  const attempt = async (provider: 'app_store' | 'google_play', write: () => Promise<void>) => {
    try {
      await write();
      outcome.restored += 1;
      touched.add(provider);
    } catch (error) {
      if (!(error instanceof BillingSyncRefusal)) throw error;
      outcome.skipped.push(error.code);
    }
  };
  for (const [productId, state] of Object.entries(subscriber.subscriptions)) {
    const provider = SUBSCRIBER_STORES[state.store];
    if (!provider) {
      outcome.skipped.push('unsupported_store');
      continue;
    }
    const [held] = await tx<{ id: string }[]>`
      SELECT s.provider_subscription_id AS id
        FROM subscriptions s JOIN prices p ON p.id = s.price_id
       WHERE s.user_id = ${member}::uuid AND s.provider = ${provider}
         AND p.provider_product_id = ${productId}
       ORDER BY s.latest_event_at DESC NULLS LAST, s.id DESC
       LIMIT 1`;
    if (!held) {
      outcome.skipped.push('not_held');
      continue;
    }
    await attempt(provider, async () => {
      await recordSubscription(
        tx,
        member,
        provider,
        webhookId,
        { type: 'RESTORE', product_id: productId, original_transaction_id: held.id },
        subscriber,
        now,
        trialIdentity,
        grantsAllowed,
      );
    });
  }
  for (const [productId, purchases] of Object.entries(subscriber.purchases)) {
    for (const purchase of purchases) {
      const provider = SUBSCRIBER_STORES[purchase.store];
      if (!provider) {
        outcome.skipped.push('unsupported_store');
        continue;
      }
      await attempt(provider, () =>
        recordPurchase(
          tx,
          member,
          provider,
          {
            type: 'NON_RENEWING_PURCHASE',
            product_id: productId,
            transaction_id: purchase.storeTransactionId,
          },
          subscriber,
        ),
      );
    }
  }
  for (const provider of touched) {
    await tx`
      INSERT INTO billing_customers (user_id, provider, provider_customer_id, revenuecat_app_user_id)
      VALUES (${member}::uuid, ${provider}, ${member}, ${member})
      ON CONFLICT (user_id, provider) DO NOTHING`;
  }
  return outcome;
};

interface Claimed {
  id: string;
  event_id: string;
  payload: { event?: RcEvent };
}

/** Marks an event failed (see `markFailed`) on a given connection or transaction. */
const markFailedIn = async (
  sql: postgres.Sql | Tx,
  id: string,
  code: string,
  permanent: boolean,
) => {
  const entry = { at: new Date().toISOString(), error: code, ...(permanent ? { permanent } : {}) };
  await sql`
    UPDATE webhook_events
       SET status = 'failed', attempts = attempts + 1,
           attempt_log = attempt_log || ${JSON.stringify([entry])}::jsonb
     WHERE id = ${id}::uuid`;
};

/**
 * Marks a failed event for `webhooks.retry` and the admin, with a payload-free reason. A refusal
 * (`BillingSyncRefusal`) can never succeed on a retry, so its entry says `permanent: true` and the
 * retry job leaves it to an admin (coordinator, D6 on P-0521); a provider error, a timeout or a
 * database error carries no such flag and is retried.
 */
export const markFailed = async (
  database: Database,
  id: string,
  code: string,
  permanent: boolean,
) => {
  await markFailedIn(database.sql, id, code, permanent);
};

/** P-1039 (TRX-815): the attempt-log code of a refund kept until its charge is recorded. */
export const REFUND_BEFORE_CHARGE = 'refund_before_charge';

/**
 * P-1039 (TRX-815): the entitlement signal after a commit, retried once. One that still fails is
 * logged with the event's id (never the member's) and counted; the change itself stands.
 */
const signalChanged = async (
  deps: BillingSyncDeps,
  member: string,
  eventId: string | null,
): Promise<boolean> => {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await deps.notify(member);
      return true;
    } catch (error) {
      last = error;
    }
  }
  deps.logger.error('billing.sync could not signal an entitlement change', {
    event: eventId,
    error: errorLabel(last),
  });
  return false;
};

/**
 * P-1340 (TRX-1115): after a refund event commits, one `job.failed` for its refund when that
 * refund failed or waits for an admin. A notice that cannot be written is logged and never undoes
 * the refund's own change.
 */
const alertRefund = async (deps: BillingSyncDeps, refundId: unknown, eventId: string | null) => {
  if (!deps.notifier) return;
  try {
    const stuck = await refundToAlert(deps.database.sql, refundId);
    if (stuck) {
      await deps.notifier.jobFailed({
        job: 'billing.sync',
        jobId: refundAlertId(stuck),
        reason: 'item_stuck',
      });
    }
  } catch (error) {
    deps.logger.error('billing.sync could not raise a refund notice', {
      event: eventId,
      error: errorLabel(error),
    });
  }
};

type Provider = 'revenuecat' | 'flutterwave';

/** The vendor clients of one attempt, every call from its memo. */
interface Vendors {
  revenueCat: RevenueCatClient;
  flutterwave: FlutterwaveClient | null;
  subscriptionControl: FlutterwaveSubscriptionControl | null;
  flutterwaveRefunds: RefundDeps['flutterwaveRefunds'];
  revenueCatRefunds: RefundDeps['revenueCatRefunds'];
  chargebacks: FlutterwaveChargebacks | null;
}

const vendorsOf = (deps: BillingSyncDeps, reads: VendorCalls): Vendors => {
  const { flutterwaveRefunds = null, revenueCatRefunds = null } = deps.refunds ?? {};
  return {
    revenueCat: memoRevenueCat(deps.revenueCat, reads),
    flutterwave: deps.flutterwave ? memoFlutterwave(deps.flutterwave, reads) : null,
    subscriptionControl: deps.subscriptionControl
      ? memoSubscriptionControl(deps.subscriptionControl, reads)
      : null,
    flutterwaveRefunds: flutterwaveRefunds
      ? memoFlutterwaveRefunds(flutterwaveRefunds, reads)
      : null,
    revenueCatRefunds: revenueCatRefunds ? memoRevenueCatRefunds(revenueCatRefunds, reads) : null,
    chargebacks: deps.chargebacks ? memoChargebacks(deps.chargebacks, reads) : null,
  };
};

/** Another run holds the event claimed: this run leaves it and claims the next one. */
class EventBusy extends Error {
  override readonly name = 'EventBusy';
  constructor(readonly eventId: string) {
    super('another billing.sync run holds this event');
  }
}

/**
 * One event. P-1405 (TRX-1180): applied in a short transaction against memoised vendor reads; a
 * read not yet made rolls the attempt back, is made with no transaction open, and the event is
 * applied again from the start (`vendor-calls.ts`). The event's session lock keeps other runs off it
 * between attempts; each attempt still claims its row `FOR UPDATE` while `received`.
 */

const processOne = async (
  deps: BillingSyncDeps,
  scope: readonly string[] | null,
  now: () => Date,
  providers: readonly Provider[],
  /** P-1039 (TRX-815): called when the entitlement signal still failed after its retry. */
  onNotifyFailed: () => void,
  /** Events another run holds, skipped for the rest of this run. */
  busy: Set<string>,
  /** P-1407: called when an event was applied on a state that changed after its vendor write. */
  onStateChanged: () => void,
): Promise<'done' | 'empty' | 'failed' | 'deferred' | 'skipped' | { waiting: Provider }> => {
  let member: string | null = null;
  let claimedId: string | null = null;
  let refundId: unknown = null;
  let creditsFailed: string | null = null;
  /** P-1407: the writes the committed attempt did not reach (the state changed after them). */
  let stateChanged: string[] = [];
  /** The event this call holds the lock of, once claimed. */
  const lock: { event: string | null } = { event: null };
  let reads = new VendorCalls();
  try {
    let result: 'done' | 'empty' | 'deferred' | 'skipped' = 'empty';
    for (;;) {
      member = null;
      refundId = null;
      creditsFailed = null;
      stateChanged = [];
      reads.begin();
      const vendors = vendorsOf(deps, reads);
      try {
        result = await applyAttempt(vendors, lock.event);
        break;
      } catch (error) {
        if (error instanceof EventBusy) {
          busy.add(error.eventId);
          claimedId = null;
          reads = new VendorCalls();
          continue;
        }
        if (!(error instanceof NeedVendorCall)) throw error;
        // A write is sent only while this run still holds the event: once the lock's session has
        // died another run may have the event, and would take this run's refund for a lost answer
        // (reviewer, #1338). The event stays `received`; nothing is sent.
        if (error.kind === 'write' && !(await stillHeld())) return 'skipped';
        // No transaction is open here: the call waits on the vendor alone.
        await reads.make(error);
        // The lock's session died: another run may have the event now. It stays `received`.
        if (!(await stillHeld())) return 'skipped';
      }
    }
    return await afterCommit(result);
  } catch (error) {
    if (error instanceof RevenueCatUnavailableError) return { waiting: 'revenuecat' };
    if (error instanceof FlutterwaveUnavailableError) return { waiting: 'flutterwave' };
    const code =
      error instanceof BillingSyncRefusal
        ? error.code
        : ((error as { code?: string }).code ?? (error as Error).name ?? 'error');
    deps.logger.error('billing.sync could not process an event', { event: claimedId, error: code });
    if (claimedId) {
      await markFailed(deps.database, claimedId, code, error instanceof BillingSyncRefusal);
    }
    return 'failed';
  } finally {
    if (lock.event) await deps.eventLock.release(lock.event);
  }

  /** Whether this run still holds the event it claimed. */
  async function stillHeld() {
    return lock.event !== null && (await deps.eventLock.held(lock.event));
  }

  /** One attempt: the event applied in one transaction, or rolled back for a vendor call. */
  async function applyAttempt(vendors: Vendors, held: string | null) {
    return deps.database.sql.begin(async (tx) => {
      // P-1407 (TRX-1182): no vendor call waits inside this transaction, reads or writes, so it
      // keeps the login's idle-in-transaction limit (P-1397) with no allowance.
      const handled = await (async () => {
        const [claimed] = await tx<(Claimed & { provider: Provider })[]>`
        SELECT id::text AS id, event_id, provider, payload FROM webhook_events
         WHERE provider = ANY(${[...providers]}::text[]) AND status = 'received' AND signature_valid
           -- A deferred event (a refund asked about again later, P-0519) waits for its time.
           AND received_at <= now()
           ${scope ? tx`AND id = ANY(${[...scope]}::uuid[])` : tx``}
           ${held ? tx`AND id = ${held}::uuid` : busy.size > 0 ? tx`AND NOT (id = ANY(${[...busy]}::uuid[]))` : tx``}
         ORDER BY received_at, id
         LIMIT 1
         FOR UPDATE SKIP LOCKED`;
        // The held event was applied or changed by another run after this one's lock was lost.
        if (!claimed) return held ? ('skipped' as const) : ('empty' as const);
        claimedId = claimed.id;
        if (!held) {
          if (!(await deps.eventLock.take(claimed.id))) throw new EventBusy(claimed.id);
          lock.event = claimed.id;
        }
        // P-1036 (TRX-812): a hand-off (`payload.source`) acts only from a row we wrote, whose id takes
        // one of our prefixes; the webhook intake refuses those ids from outside. A signed vendor body
        // that names a source is refused for good and changes nothing.
        const source = (claimed.payload as { source?: unknown } | null)?.source;
        if (source !== undefined && !isInternalEventId(claimed.event_id)) {
          throw new BillingSyncRefusal('forged_source');
        }
        if (isRefundEvent(claimed.payload)) {
          refundId = claimed.payload.data?.refund_id;
          member = await applyRefund(
            tx,
            {
              database: deps.database,
              flutterwave: vendors.flutterwave,
              flutterwaveRefunds: vendors.flutterwaveRefunds,
              revenueCatRefunds: vendors.revenueCatRefunds,
              madeThisRun: (key) => reads.has(key),
            },
            claimed.payload,
          );
          await tx`
          UPDATE webhook_events SET status = 'processed', processed_at = now(),
                 attempts = attempts + 1
           WHERE id = ${claimed.id}::uuid`;
          return 'done' as const;
        }
        if (isDisputeEvent(claimed.payload)) {
          member = await applyDisputeDecision(tx, vendors.chargebacks, claimed.payload);
          await tx`
          UPDATE webhook_events SET status = 'processed', processed_at = now(),
                 attempts = attempts + 1
           WHERE id = ${claimed.id}::uuid`;
          return 'done' as const;
        }
        // P-0513: a web trial's grant needs no provider, so it never waits for one.
        if (isTrialStart(claimed.payload)) {
          member = await applyTrialStart(tx, claimed.payload);
          await tx`
          UPDATE webhook_events SET status = 'processed', processed_at = now(),
                 attempts = attempts + 1
           WHERE id = ${claimed.id}::uuid`;
          return 'done' as const;
        }
        if (claimed.provider === 'flutterwave') {
          if (!vendors.flutterwave) throw new FlutterwaveUnavailableError('not configured');
          const parked: { code: string | null } = { code: null };
          member = await applyFlutterwave(
            tx,
            vendors.flutterwave,
            deps.deployment ?? 'sandbox',
            claimed.payload as StoredFlutterwaveEvent,
            now(),
            vendors.subscriptionControl,
            (code) => {
              parked.code = code;
            },
          );
          if (parked.code) {
            // P-1297 (TRX-1071): the payment is recorded (committed with this transaction) and the
            // event is failed for good, so `webhooks.retry` alerts it once and never retries it.
            await markFailedIn(tx, claimed.id, parked.code, true);
            deps.logger.warn('billing.sync parked a Flutterwave payment for an admin', {
              event: claimed.id,
              error: parked.code,
            });
            return 'deferred' as const;
          }
          await tx`
          UPDATE webhook_events SET status = 'processed', processed_at = now(),
                 attempts = attempts + 1
           WHERE id = ${claimed.id}::uuid`;
          return 'done' as const;
        }
        const event = claimed.payload.event;
        if (!event?.type) throw new BillingSyncRefusal('unreadable_event');
        if (event.type === 'RESTORE') {
          // P-0511: only the member API's own rows act (`restore:<member>:<hour>`); the webhook
          // intake stores an outside RESTORE as ignored, so it is never claimed.
          if (!claimed.event_id.startsWith(`restore:${event.app_user_id ?? ''}:`)) {
            throw new BillingSyncRefusal('unreadable_event');
          }
          member = await memberOf(tx, event.app_user_id);
          const subscriber = await vendors.revenueCat.subscriber(member);
          const restore = subscriber
            ? await restoreFromProvider(
                tx,
                member,
                claimed.id,
                subscriber,
                now(),
                deps.trialIdentity ?? null,
                grantsIn(deps),
              )
            : { restored: 0, skipped: [] };
          deps.logger.info('billing.sync restored a member', {
            event: claimed.id,
            restored: restore.restored,
            skipped: restore.skipped,
          });
          await tx`
          UPDATE webhook_events SET status = 'processed', processed_at = now(),
                 attempts = attempts + 1
           WHERE id = ${claimed.id}::uuid`;
          return 'done' as const;
        }
        // Q4 (coordinator, 14 Dec 2026): a transfer is recorded and left for an admin.
        if (event.type === 'TRANSFER') throw new BillingSyncRefusal('transfer_needs_admin');
        member = await memberOf(tx, event.app_user_id);
        const provider = STORES[event.store ?? ''];
        if (!provider) throw new BillingSyncRefusal('unsupported_store');
        // Rule 3: the provider is re-queried before anything changes.
        const subscriber = await vendors.revenueCat.subscriber(event.app_user_id!);
        if (!subscriber) throw new BillingSyncRefusal('not_in_provider_state');
        let applied: 'applied' | 'charge_not_recorded' = 'applied';
        if (event.type === 'NON_RENEWING_PURCHASE') {
          await recordPurchase(tx, member, provider, event, subscriber);
        } else {
          applied = await recordSubscription(
            tx,
            member,
            provider,
            claimed.id,
            event,
            subscriber,
            now(),
            deps.trialIdentity ?? null,
            grantsIn(deps),
          );
        }
        await tx`
        INSERT INTO billing_customers (user_id, provider, provider_customer_id,
                                       revenuecat_app_user_id)
        VALUES (${member}::uuid, ${provider}, ${event.app_user_id!}, ${event.app_user_id!})
        ON CONFLICT (user_id, provider) DO NOTHING`;
        if (applied === 'charge_not_recorded') {
          // P-1039 (TRX-815): committed, but kept for a retry (no permanent mark) until the charge.
          await markFailedIn(tx, claimed.id, REFUND_BEFORE_CHARGE, false);
          deps.logger.warn('billing.sync kept a refund until its charge is recorded', {
            event: claimed.id,
          });
          return 'deferred' as const;
        }
        await tx`
        UPDATE webhook_events SET status = 'processed', processed_at = now(),
               attempts = attempts + 1
         WHERE id = ${claimed.id}::uuid`;
        return 'done' as const;
      })();
      // P-1407 (TRX-1182): a write this run made for the event that this attempt did not reach:
      // the state it was decided on changed between the attempts, and the event was applied on
      // the new one. Noted in the event's log, kept before a failure entry so `webhooks.retry`
      // still reads that one last; the names of the calls only, never their arguments.
      const unused = reads.unusedWrites();
      if ((handled === 'done' || handled === 'deferred') && claimedId && unused.length > 0) {
        const entry = JSON.stringify({
          at: new Date().toISOString(),
          warning: STATE_CHANGED,
          writes: unused.map(callName),
        });
        await tx`
          UPDATE webhook_events
             SET attempt_log = CASE
                   WHEN status = 'failed' AND jsonb_array_length(attempt_log) > 0
                     THEN jsonb_insert(attempt_log, '{-1}', ${entry}::jsonb)
                   ELSE attempt_log || jsonb_build_array(${entry}::jsonb)
                 END
           WHERE id = ${claimedId}::uuid`;
        stateChanged = unused.map(callName);
      }
      // P-1329 (TRX-1103; GAP-MOD10-74): a credit that waited for a paid plan is applied in the
      // same transaction once the member has one, whichever event or provider started it. A
      // failure there is rolled back to its savepoint and never holds up the plan.
      const touched = member as string | null;
      if (handled === 'done' && touched) {
        const credits = await applyWaitingCredits(tx, touched);
        if ('failed' in credits) creditsFailed = credits.failed;
        else if (credits.applied > 0) {
          deps.logger.info('billing.sync applied waiting credits', {
            event: claimedId,
            credits: credits.applied,
          });
        }
      }
      return handled;
    });
  }

  /** After the commit: the credits alert, the entitlement signal and the refund notice. */
  async function afterCommit(result: 'done' | 'empty' | 'deferred' | 'skipped') {
    const changed = stateChanged as string[];
    if (changed.length > 0) {
      deps.logger.warn(
        'billing.sync applied an event on a state that changed after its vendor write',
        {
          event: claimedId,
          writes: changed,
        },
      );
      onStateChanged();
    }
    const failedMember = member as string | null;
    if (creditsFailed && failedMember) {
      deps.logger.error('billing.sync could not apply waiting credits; they wait', {
        event: claimedId,
        error: creditsFailed,
      });
      await deps.notifier
        ?.jobFailed({
          job: 'billing.sync',
          jobId: `credits:${failedMember}`,
          reason: 'item_stuck',
        })
        .catch((error: unknown) =>
          deps.logger.warn('billing.sync could not raise the credits alert', {
            error: error instanceof Error ? error.name : 'error',
          }),
        );
    }
    if ((result === 'done' || result === 'deferred') && member) {
      if (!(await signalChanged(deps, member, claimedId))) onNotifyFailed();
    }
    if (result === 'done' && refundId !== null) await alertRefund(deps, refundId, claimedId);
    return result;
  }
};

/**
 * Processes up to `BILLING_SYNC_BATCH` received RevenueCat and Flutterwave events. A provider
 * without its secret key waits (nothing is granted unverified) while the other's go on.
 */
export const syncRevenueCatEvents = async (
  deps: BillingSyncDeps,
  {
    signal,
    onlyEvents,
    now = () => new Date(),
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these events and no others (the suites share a database). */
    onlyEvents?: readonly string[];
    now?: () => Date;
  } = {},
): Promise<BillingSyncOutcome> => {
  const outcome: BillingSyncOutcome = { processed: 0, failed: 0, waiting: false };
  // A provider that is not configured waits; the other's events are still processed.
  let providers: Provider[] = ['revenuecat', 'flutterwave'];
  const busy = new Set<string>();
  for (let i = 0; i < BILLING_SYNC_BATCH; i += 1) {
    if (signal?.aborted || providers.length === 0) break;
    const result = await processOne(
      deps,
      onlyEvents ?? null,
      now,
      providers,
      () => {
        outcome.notifyFailed = (outcome.notifyFailed ?? 0) + 1;
      },
      busy,
      () => {
        outcome.stateChangedAfterWrite = (outcome.stateChangedAfterWrite ?? 0) + 1;
      },
    );
    if (result === 'empty') break;
    // P-1405: left for the run that holds it, or for the next run; not counted.
    if (result === 'skipped') continue;
    if (typeof result === 'object') {
      outcome.waiting = true;
      providers = providers.filter((p) => p !== result.waiting);
      continue;
    }
    if (result === 'done') outcome.processed += 1;
    // A refund kept for its charge (P-1039), or a Flutterwave payment parked for an admin (P-1297),
    // is `failed` for `webhooks.retry`, so counted so here.
    else outcome.failed += 1;
  }
  if (outcome.stateChangedAfterWrite) await alertStateConflicts(deps);
  return outcome;
};

/**
 * P-1407 (TRX-1182): one `job.failed` a day (its id names the UTC day, and the notifier keeps one
 * per id) once more than STATE_CONFLICTS_ALERT_PER_DAY events in the last 24 hours, rolling (as
 * GAP-MOD11-35's "per day"), were applied on a state that changed after their vendor write. Read
 * only after a run that noted one. A failure to count or to alert is logged; the events stand.
 */
const alertStateConflicts = async (deps: BillingSyncDeps) => {
  if (!deps.notifier) return;
  try {
    const [row] = await deps.database.sql<{ n: number; day: string }[]>`
      SELECT count(*)::int AS n, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
        FROM webhook_events w, LATERAL jsonb_array_elements(w.attempt_log) e
       WHERE w.attempt_log @> ${JSON.stringify([{ warning: STATE_CHANGED }])}::jsonb
         AND e ->> 'warning' = ${STATE_CHANGED}
         AND (e ->> 'at')::timestamptz > now() - interval '24 hours'`;
    if (!row || row.n <= STATE_CONFLICTS_ALERT_PER_DAY) return;
    deps.logger.error('billing.sync: events keep changing under their vendor writes', {
      events: row.n,
    });
    await deps.notifier.jobFailed({
      job: 'billing.sync',
      jobId: `state-conflict:${row.day}`,
      reason: 'item_stuck',
    });
  } catch (error) {
    deps.logger.error('billing.sync could not raise the state conflict alert', {
      error: errorLabel(error),
    });
  }
};

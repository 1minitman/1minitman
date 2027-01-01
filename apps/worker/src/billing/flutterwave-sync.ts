import {
  mismatchOf,
  type FlutterwaveClient,
  type FlutterwaveEnvironment,
  type VerifiedPayment,
} from '@1minitman/billing';
import type { FlutterwaveSubscriptionControl } from '@1minitman/billing';
import type postgres from 'postgres';
import {
  applyMissedRenewal,
  applyRecurringCharge,
  isRecurringCharge,
  webAccessEnd,
} from './flutterwave-renewal';
import { BillingSyncRefusal, memberOf, termsAcceptedAt } from './sync-common';
import {
  applyPause,
  applyResume,
  applyUncancel,
  markErasureCancelled,
} from './web-billing-handoffs';

// `billing.sync` for Flutterwave (MOD-10-API-04a, P-0512; plan §4.1, rules 1, 3, 4, 19; TRX-302;
// GAP-MOD10-48). A stored Flutterwave event (the webhook, or the verify route's hand-off) names
// only our reference. Flutterwave is asked about it again; who and what it is for comes from the
// `meta` we set at checkout, and the payment counts only when its status, reference, amount,
// currency, member and environment all match. One transactions row per reference, so the webhook
// and the hand-off, in either order or at once, apply it once.

type Tx = postgres.TransactionSql;

/** The statuses `uq_subs_one_live` counts as live (rule 5; `on_hold` included, OD-37). */
export const LIVE = ['trialing', 'active', 'grace', 'on_hold', 'cancelled', 'paused'];

interface PriceRow {
  price_id: string;
  product_id: number;
  amount: number;
  kind: string;
  plan_code: 'premium' | 'gold' | null;
}

/** Flutterwave's payment type, in our `pay_method_t`. */
export const methodOf = (paymentType: string | null) => {
  if (paymentType === 'bank_transfer' || paymentType === 'banktransfer') return 'bank_transfer';
  if (paymentType === 'ussd') return 'ussd';
  return 'card';
};

/** `MM/YY` into a month and a four-digit year, or nulls. */
export const expiryOf = (expiry: string | null): { month: number | null; year: number | null } => {
  const match = /^(\d{2})\/(\d{2})$/.exec(expiry ?? '');
  if (!match) return { month: null, year: null };
  const month = Number(match[1]);
  return month >= 1 && month <= 12
    ? { month, year: 2000 + Number(match[2]) }
    : { month: null, year: null };
};

const priceOf = async (tx: Tx, priceId: string): Promise<PriceRow> => {
  const [row] = await tx<PriceRow[]>`
    SELECT p.id::text AS price_id, p.product_id, p.amount_usd_cents::int AS amount,
           pr.kind::text AS kind, pr.plan_code::text AS plan_code
      FROM prices p JOIN products pr ON pr.id = p.product_id
     WHERE p.id = ${priceId}::uuid AND p.provider = 'flutterwave'`;
  if (!row) throw new BillingSyncRefusal('unknown_product');
  return row;
};

const startOf = (verified: VerifiedPayment, now: Date) => verified.createdAt ?? now.toISOString();

/**
 * The card a plan was paid with becomes the member's saved card (rule 19: Flutterwave's token and
 * the masked card only). One default card per member (`uq_payment_methods_default`): an earlier
 * one stops being the default first.
 */
export const saveCard = async (
  tx: Tx,
  member: string,
  card: NonNullable<VerifiedPayment['card']>,
) => {
  const { month, year } = expiryOf(card.expiry);
  await tx`
    UPDATE payment_methods SET is_default = false, updated_at = now()
     WHERE user_id = ${member}::uuid AND is_default AND removed_at IS NULL
       AND NOT (provider = 'flutterwave' AND provider_token_ref = ${card.token})`;
  await tx`
    INSERT INTO payment_methods (user_id, provider, provider_token_ref, method, card_brand,
                                 card_last4, exp_month, exp_year)
    VALUES (${member}::uuid, 'flutterwave', ${card.token}, 'card',
            ${card.brand?.slice(0, 20) ?? null}, ${card.last4}, ${month}, ${year})
    ON CONFLICT (provider, provider_token_ref) DO UPDATE
       SET is_default = true, removed_at = NULL, updated_at = now()`;
};

/**
 * Applies one stored Flutterwave event; answers the member it concerned. A declined payment is
 * recorded as a failed transaction (so the web app can say so) and grants nothing.
 */
export const applyFlutterwave = async (
  tx: Tx,
  client: FlutterwaveClient,
  deployment: FlutterwaveEnvironment,
  payload: StoredFlutterwaveEvent,
  now: Date,
  /** Re-activation for a suspension's resume (P-0522); absent, a resume waits for it. */
  control: FlutterwaveSubscriptionControl | null = null,
  /**
   * P-1297 (TRX-1071): told when the payment is recorded but its event must wait for an admin
   * (the caller marks the event failed for good, which `webhooks.retry` alerts once).
   */
  onParked: (code: string) => void = () => {},
): Promise<string | null> => {
  if (payload.source === 'cancel' || payload.source === 'downgrade') {
    return applyPlanChange(tx, client, payload.source, payload.data ?? {});
  }
  // P-0522 (TRX-310): MOD-05's suspension pause and resume, and MOD-16's erasure cancel, handed off
  // by request_web_billing_handoff() (0127). An erasure cancels as a member's cancel does.
  if (payload.source === 'pause') return applyPause(tx, client, payload.data ?? {});
  if (payload.source === 'resume') return applyResume(tx, control, payload.data ?? {});
  // P-0875: an A19 admin's resume of a cancel or a scheduled downgrade.
  if (payload.source === 'uncancel') return applyUncancel(tx, control, payload.data ?? {});
  if (payload.source === 'erasure_cancel') {
    const member = await applyPlanChange(tx, client, 'cancel', {
      ...(payload.data ?? {}),
      reasons: ['other'],
    });
    await markErasureCancelled(tx, member);
    return member;
  }
  if (payload.source === 'stop') return applyStop(tx, client, payload.data ?? {});
  // P-1292 (TRX-1066; GAP-MOD10-124): Flutterwave's own recurring charges, from the webhook or from
  // billing.renewal_watch's backstop, and the backstop's renewal that never came.
  if (payload.source === 'renewal_missed') return applyMissedRenewal(tx, payload.data ?? {});
  const chargeId = chargeIdOf(payload.data?.id);
  let txRef = payload.data?.tx_ref;
  if (payload.source === 'renewal_poll' && !chargeId) {
    throw new BillingSyncRefusal('unreadable_event');
  }
  // The verify route's hand-off is always our checkout's first payment; a webhook is recurring
  // unless it is (`isRecurringCharge`: our ledger decides, never the body's meta). A backstop
  // hand-off is decided once Flutterwave has answered for the charge.
  if (
    chargeId &&
    (payload.source === 'renewal_poll' ||
      (payload.source !== 'verify' && (await isRecurringCharge(tx, txRef, chargeId))))
  ) {
    const applied = await applyRecurringCharge(tx, client, deployment, chargeId, now, onParked);
    if (applied === null || typeof applied === 'string') return applied;
    // Our checkout's first payment after all: the checkout path below applies it.
    txRef = applied.firstPayment;
  }
  if (typeof txRef !== 'string') throw new BillingSyncRefusal('unreadable_event');
  // Rule 3: Flutterwave is asked again; nothing in the stored body is believed.
  const verified = await client.verifyByReference(txRef);
  if (!verified?.memberId || !verified.priceId)
    throw new BillingSyncRefusal('not_in_provider_state');
  const member = await memberOf(tx, verified.memberId);
  // One Flutterwave apply per member at a time: two payments landing together (two checkouts in
  // flight) are applied one after the other, so the second sees the first's subscription (rule 5,
  // GAP-MOD10-60). Taken first, before any row lock, so it cannot deadlock.
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`billing.member:${member}`}, 0))`;
  const price = await priceOf(tx, verified.priceId);
  const [user] = await tx<{ email: string | null }[]>`
    SELECT email::text AS email FROM users WHERE id = ${member}::uuid`;
  // P-0516: an upgrade's first payment is the prorated amount we asked for, kept in meta.
  const change = verified.change ?? null;
  const expected = change ? change.amountDueUsdCents : price.amount;
  const mismatch = mismatchOf(
    {
      txRef,
      amountUsdCents: expected,
      // The address the checkout was made out to (GAP-MOD10-48): a later change of the member's
      // e-mail leaves a payment made to the earlier one valid. meta.member_id ties it to them.
      memberEmail: verified.metaEmail ?? user?.email ?? '',
      environment: client.environment,
    },
    verified,
    deployment,
  );
  const environment = client.environment;
  const key = `flutterwave:${txRef}`;
  // Purchase evidence (P-0535; TRX-319): the checkout session's device, only if it is a device of
  // this member; the terms they had accepted when they paid. Flutterwave documents no 3-D Secure
  // result we can read (GAP-MOD10-99), and no trusted country reaches here yet (GAP-MOD10-97).
  const deviceId =
    verified.deviceId && /^[0-9a-f-]{36}$/i.test(verified.deviceId) ? verified.deviceId : null;
  const device = tx`(SELECT d.id FROM devices d
                      WHERE d.id = ${deviceId}::uuid AND d.user_id = ${member}::uuid)`;

  if (mismatch === 'status') {
    // Declined or abandoned: kept for the member's history, nothing granted.
    await tx`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                failure_code, environment, device_id, terms_document_id)
      VALUES (${member}::uuid, ${price.product_id}, ${price.price_id}::uuid, 'flutterwave',
              ${verified.id}, ${key}, ${change?.kind ?? 'purchase'}, 'failed', ${expected},
              ${methodOf(verified.paymentType)}, ${verified.status.slice(0, 40)}, ${environment},
              ${device}, ${termsAcceptedAt(tx, member, startOf(verified, now))})
      ON CONFLICT (idempotency_key) DO NOTHING`;
    return member;
  }
  if (mismatch) throw new BillingSyncRefusal(`payment_mismatch_${mismatch}`);

  const oneOff = price.kind === 'one_off';
  const card = verified.card;
  const [paid] = await tx<{ id: string }[]>`
    INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                              idempotency_key, kind, status, amount_usd_cents,
                              proration_credit_usd_cents, payment_method,
                              card_brand, card_last4, occurred_at, environment,
                              fulfilment_pending_at, device_id, terms_document_id)
    VALUES (${member}::uuid, ${price.product_id}, ${price.price_id}::uuid, 'flutterwave',
            ${verified.id}, ${key}, ${change?.kind ?? 'purchase'}, 'succeeded', ${expected},
            ${change?.kind === 'upgrade' ? price.amount - expected : 0},
            ${methodOf(verified.paymentType)}, ${card?.brand?.slice(0, 20) ?? null},
            ${card?.last4 ?? null}, ${startOf(verified, now)}::timestamptz, ${environment},
            ${oneOff ? now.toISOString() : null}::timestamptz, ${device},
            ${termsAcceptedAt(tx, member, startOf(verified, now))})
    ON CONFLICT (idempotency_key) DO UPDATE
       SET provider_transaction_id = EXCLUDED.provider_transaction_id, status = 'succeeded',
           payment_method = EXCLUDED.payment_method, card_brand = EXCLUDED.card_brand,
           card_last4 = EXCLUDED.card_last4, occurred_at = EXCLUDED.occurred_at,
           failure_code = NULL, fulfilment_pending_at = EXCLUDED.fulfilment_pending_at,
           device_id = EXCLUDED.device_id, terms_document_id = EXCLUDED.terms_document_id
     WHERE transactions.status = 'failed'
    RETURNING id::text AS id`;
  // Applied already, by the other copy of this event. A failed attempt on the same reference is
  // replaced by the paid retry (the hosted page keeps the reference), never the reverse.
  if (!paid) return member;
  // Rule 1 and GAP-MOD10-29: a Black Badge waits for the BadgePayment adapter.
  if (oneOff || !price.plan_code) return member;
  if (change) {
    await applyChangePayment(tx, client, {
      member,
      paidId: paid.id,
      change,
      plan: price.plan_code,
      priceId: price.price_id,
      verified,
      start: startOf(verified, now),
      environment,
    });
    return member;
  }

  const subscriptionId = (await client.subscriptionOf(verified.id)) ?? `fw-tx:${verified.id}`;
  const start = startOf(verified, now);
  // P-1285 (TRX-1059): a payment on a Flutterwave subscription we already hold that has ended or is
  // ending (cancelled, switched down, or lapsed at its period end) is no new plan: a charge
  // Flutterwave made after we stopped it. It is kept for an admin refund (`subscription_ended`),
  // the subscription is stopped again, and nothing is granted. Without this the insert below
  // would break `UNIQUE (provider, provider_subscription_id)` and the event would fail for ever.
  const [ended] = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM subscriptions
     WHERE provider = 'flutterwave' AND provider_subscription_id = ${subscriptionId}
       AND (cancel_at_period_end OR status IN ('cancelled', 'lapsed', 'refunded', 'revoked'))`;
  if (ended) {
    await tx`
      UPDATE transactions SET failure_code = 'subscription_ended', fulfilment_pending_at = now()
       WHERE id = ${paid.id}::uuid`;
    await queueStop(tx, subscriptionId, member, verified.customerEmail);
    return member;
  }
  // Rule 5: one live subscription. A plan paid while one is live (two checkouts in flight) keeps
  // its money row, gets no second subscription and waits for an admin refund (GAP-MOD10-60).
  // A savepoint, so a concurrent insert that wins the unique index leaves this payment recorded.
  const sub = await tx
    .savepoint(
      (sp) => sp<{ id: string; ends: string }[]>`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   environment, status, current_period_start, current_period_end,
                                   latest_event_at)
        SELECT ${member}::uuid, ${price.plan_code}, ${price.price_id}::uuid, 'flutterwave',
               ${subscriptionId}, ${environment}, 'active', ${start}::timestamptz,
               ${start}::timestamptz + interval '1 month', now()
         WHERE NOT EXISTS (SELECT 1 FROM subscriptions s
                            WHERE s.user_id = ${member}::uuid AND s.status IN ${tx(LIVE)})
        RETURNING id::text AS id, current_period_end::text AS ends`,
    )
    .then(
      ([row]) => row ?? null,
      (error: { code?: string; constraint_name?: string }) => {
        if (error.code === '23505' && error.constraint_name === 'uq_subs_one_live') return null;
        throw error;
      },
    );
  if (!sub) {
    // P-1297 (TRX-1071; GAP-MOD10-124): a payment on the member's OWN live Flutterwave
    // subscription is no second plan: it is a recurring charge that came back with our first
    // checkout's meta. Stopping "the subscription it started" would stop the member's own plan.
    // It is kept for an admin (`renewal_unmatched`, in A19's pending list), its event is parked
    // and alerted once, nothing is granted and nothing is stopped. P-1292 will apply such charges
    // as renewals. A payment that started a different subscription is still stopped below.
    const [own] = await tx<{ id: string }[]>`
      SELECT id::text AS id FROM subscriptions
       WHERE user_id = ${member}::uuid AND provider = 'flutterwave'
         AND provider_subscription_id = ${subscriptionId} AND status IN ${tx(LIVE)}`;
    if (own) {
      await tx`
        UPDATE transactions SET failure_code = 'renewal_unmatched', fulfilment_pending_at = now()
         WHERE id = ${paid.id}::uuid`;
      onParked('renewal_unmatched');
      return member;
    }
    await tx`
      UPDATE transactions SET failure_code = 'subscription_exists', fulfilment_pending_at = now()
       WHERE id = ${paid.id}::uuid`;
    // The payment started a recurring subscription at Flutterwave: stop it, or the card would be
    // charged again every month for a plan the member does not get (reviewer, 14 Dec 2026).
    await queueStop(tx, subscriptionId, member, verified.customerEmail);
    return member;
  }
  await tx`UPDATE transactions SET subscription_id = ${sub.id}::uuid WHERE id = ${paid.id}::uuid`;
  await tx`
    INSERT INTO subscription_events (subscription_id, event, to_plan, occurred_at, details)
    VALUES (${sub.id}::uuid, 'created', ${price.plan_code}, now(),
            ${JSON.stringify({ store: 'flutterwave', environment })}::jsonb)`;
  // P-0513 (TRX-300): a web trial converts when its member subscribes on the web while it runs
  // (cancelled or not); a trial that already ended is not a conversion (review, 15 Dec 2026).
  const converted = await tx`
    UPDATE trials SET converted_at = now(), subscription_id = ${sub.id}::uuid
     WHERE user_id = ${member}::uuid AND provider = 'flutterwave' AND converted_at IS NULL
       AND ends_at > now()
    RETURNING id`;
  // P-0943 (TRX-718, GAP-MOD10-118): the converting payment is a trial conversion, as RevenueCat
  // records one, so reports by kind agree across providers.
  if (converted.length > 0) {
    await tx`UPDATE transactions SET kind = 'trial_conversion' WHERE id = ${paid.id}::uuid`;
  }
  if (card) await saveCard(tx, member, card);
  // Rule 4: through the entitlement service. Access runs `billing.web_renewal_buffer_hours` past
  // the period end, so a renewal's webhook can arrive before it lapses (P-1292, ruling 5).
  await tx`
    SELECT grant_entitlement(${member}::uuid, 'subscription'::grant_source_t, ${sub.id}::uuid,
                             ${price.plan_code}::plan_t, ${start}::timestamptz,
                             ${await webAccessEnd(tx, sub.ends)}::timestamptz,
                             'flutterwave:charge.completed'::text)`;
  return member;
};

// ---------------------------------------------------------------------------------------------
// MOD-10-API-04b (P-0516; rules 4, 7, 9; TRX-307): changes to a live web plan. The API never writes
// them: it stores a hand-off event (cancel, downgrade) or makes a checkout (upgrade, renewal
// retry), and this file applies each once, in the same single path as every other payment.
// ---------------------------------------------------------------------------------------------

/** A stored Flutterwave event: a webhook or the verify hand-off (a payment), or a P-0516 hand-off. */
export interface StoredFlutterwaveEvent {
  source?: string;
  data?: {
    /** Flutterwave's transaction id (a webhook, or billing.renewal_watch's `renewal_poll`). */
    id?: unknown;
    tx_ref?: unknown;
    period_end?: unknown;
    subscription_id?: unknown;
    member_id?: unknown;
    reasons?: unknown;
    plan?: unknown;
    provider_subscription_id?: unknown;
    customer_email?: unknown;
    /** Who asked: `admin:<id>` for an A19 action (P-0875), MOD-05 or MOD-16 for theirs. */
    requested_by?: unknown;
    paused_reason?: unknown;
  };
}

interface HeldSubscription {
  id: string;
  plan: 'premium' | 'gold';
  status: string;
  provider_subscription_id: string | null;
  cancel_at_period_end: boolean;
  ends: string;
  /** P-1407 (TRX-1182): the row's state, which a vendor write here is decided on. */
  version: string;
}

/** The member's web subscription, locked for the change; null when it is not live any more. */
const heldSubscription = async (tx: Tx, member: string, id: unknown) => {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await tx<HeldSubscription[]>`
    SELECT id::text AS id, plan_code::text AS plan, status::text AS status,
           provider_subscription_id, cancel_at_period_end, current_period_end::text AS ends,
           concat_ws('|', status, cancel_at_period_end, paused_reason, scheduled_plan_code,
                     latest_event_at, updated_at) AS version
      FROM subscriptions
     WHERE id = ${id}::uuid AND user_id = ${member}::uuid AND provider = 'flutterwave'
       AND status IN ${tx(LIVE)}
     FOR UPDATE`;
  return row ?? null;
};

/** A Flutterwave transaction id from a stored event: an integer, as a number or a string. */
const chargeIdOf = (id: unknown) =>
  (typeof id === 'number' && Number.isSafeInteger(id)) ||
  (typeof id === 'string' && /^[0-9]+$/.test(id))
    ? String(id)
    : null;

/** A Flutterwave subscription id we can act on; our `fw-tx:` fallback is not one (GAP-MOD10-56). */
const flutterwaveId = (id: string | null) => (id && /^[0-9]+$/.test(id) ? id : null);

/**
 * A paid upgrade or renewal retry. The plan's subscription row is kept and moved: the new plan (or
 * the same one, renewed) starts at the payment, on the subscription Flutterwave started for it.
 * Grants go through the entitlement service only (rule 4): the new one first, then the old ones
 * revoked. A subscription that is no longer live, or no longer the kind the change expected, keeps
 * the payment for an admin refund (GAP-MOD10-60), as a paid plan alongside a live one does.
 */
const applyChangePayment = async (
  tx: Tx,
  client: FlutterwaveClient,
  input: {
    member: string;
    paidId: string;
    change: NonNullable<VerifiedPayment['change']>;
    plan: 'premium' | 'gold';
    priceId: string;
    verified: VerifiedPayment;
    start: string;
    environment: FlutterwaveEnvironment;
  },
) => {
  const { member, change, verified } = input;
  const held = await heldSubscription(tx, member, change.fromSubscription);
  const fits =
    held &&
    (change.kind === 'upgrade'
      ? held.status === 'active' && !held.cancel_at_period_end && held.plan !== input.plan
      : held.status === 'grace' && held.plan === input.plan);
  const subscriptionId = (await client.subscriptionOf(verified.id)) ?? `fw-tx:${verified.id}`;
  if (!held || !fits) {
    await tx`
      UPDATE transactions SET failure_code = 'subscription_changed', fulfilment_pending_at = now()
       WHERE id = ${input.paidId}::uuid`;
    // As for a plan paid while one is live: the subscription this payment started is stopped.
    await queueStop(tx, subscriptionId, member, verified.customerEmail);
    return;
  }
  const [moved] = await tx<{ ends: string }[]>`
    UPDATE subscriptions
       SET plan_code = ${input.plan}, price_id = ${input.priceId}::uuid,
           provider_subscription_id = ${subscriptionId}, environment = ${input.environment},
           status = 'active', current_period_start = ${input.start}::timestamptz,
           current_period_end = ${input.start}::timestamptz + interval '1 month',
           grace_ends_at = NULL, cancel_at_period_end = false, cancelled_at = NULL,
           scheduled_plan_code = NULL, scheduled_change_at = NULL, latest_event_at = now(),
           updated_at = now()
     WHERE id = ${held.id}::uuid
    RETURNING current_period_end::text AS ends`;
  await tx`UPDATE transactions SET subscription_id = ${held.id}::uuid WHERE id = ${input.paidId}::uuid`;
  await tx`
    INSERT INTO subscription_events (subscription_id, event, from_plan, to_plan, occurred_at, details)
    VALUES (${held.id}::uuid, ${change.kind === 'upgrade' ? 'upgraded' : 'recovered'},
            ${held.plan}, ${input.plan}, now(),
            ${JSON.stringify({ store: 'flutterwave', environment: input.environment })}::jsonb)`;
  if (verified.card) await saveCard(tx, member, verified.card);
  await tx`
    SELECT grant_entitlement(${member}::uuid, 'subscription'::grant_source_t, ${held.id}::uuid,
                             ${input.plan}::plan_t, ${input.start}::timestamptz,
                             ${await webAccessEnd(tx, moved!.ends)}::timestamptz,
                             ${`flutterwave:${change.kind}`}::text)`;
  const stale = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM entitlement_grants
     WHERE source = 'subscription' AND source_id = ${held.id}::uuid AND revoked_at IS NULL
       AND NOT (plan_code = ${input.plan}::plan_t AND starts_at = ${input.start}::timestamptz)`;
  for (const grant of stale) {
    await tx`SELECT revoke_entitlement(${grant.id}::uuid, ${`flutterwave:${change.kind}`}::text)`;
  }
  // The old plan's Flutterwave subscription stops renewing. Its own event, so a failed or slow
  // cancel is retried on its own and never undoes the change (coordinator, 14 Dec 2026). A renewal
  // retry has none to stop: Flutterwave cancels a subscription after its own retries fail.
  if (change.kind === 'upgrade') {
    await queueStop(tx, held.provider_subscription_id, member, null);
  }
};

/**
 * Queues the stop of a Flutterwave subscription as its own event (`stop:<id>`, once per id), so a
 * failed or slow cancel is retried on its own. Our `fw-tx:` fallback names none: nothing to stop.
 */
export const queueStop = async (
  tx: Tx,
  providerSubscriptionId: string | null,
  member: string,
  customerEmail: string | null,
) => {
  const id = flutterwaveId(providerSubscriptionId);
  if (!id) return;
  await tx`
    INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
    VALUES ('flutterwave', ${`stop:${id}`}, 'subscription.stop', true,
            ${JSON.stringify({ source: 'stop', data: { provider_subscription_id: id, member_id: member, customer_email: customerEmail } })}::jsonb)
    ON CONFLICT (provider, event_id) DO NOTHING`;
};

/** The member's e-mail, to find a subscription already cancelled at Flutterwave. */
const emailOf = async (tx: Tx, member: string) => {
  const [row] = await tx<{ email: string | null }[]>`
    SELECT email::text AS email FROM users WHERE id = ${member}::uuid`;
  return row?.email ?? null;
};

/**
 * A cancel or a scheduled downgrade the member asked for (rule 7). Flutterwave is told first, then
 * the row records it, so a failure leaves the row as it was and the event is retried. Since P-1407
 * (TRX-1182) billing.sync tells Flutterwave between two attempts, with no transaction open; the
 * cancel is keyed on the row's state (`version`), and Flutterwave's client counts one already made
 * as done, so a retry or a replay on a changed state is safe. Access is kept until the period end
 * either way.
 */
const applyPlanChange = async (
  tx: Tx,
  client: FlutterwaveClient,
  kind: 'cancel' | 'downgrade',
  data: NonNullable<StoredFlutterwaveEvent['data']>,
): Promise<string> => {
  const member = await memberOf(
    tx,
    typeof data.member_id === 'string' ? data.member_id : undefined,
  );
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`billing.member:${member}`}, 0))`;
  const held = await heldSubscription(tx, member, data.subscription_id);
  if (!held) throw new BillingSyncRefusal('subscription_not_live');
  // Already stopped: a downgrade before, or Flutterwave itself after failed renewals (grace).
  const stopped =
    held.cancel_at_period_end || held.status === 'grace' || held.status === 'cancelled';
  if (!stopped) {
    const id = flutterwaveId(held.provider_subscription_id);
    if (!id) throw new BillingSyncRefusal('no_provider_subscription');
    await client.cancelSubscription(id, await emailOf(tx, member), held.version);
  }
  if (kind === 'cancel') {
    const reasons = Array.isArray(data.reasons)
      ? data.reasons.filter((r): r is string => CANCEL_REASONS.has(r as string))
      : [];
    await tx`
      UPDATE subscriptions
         SET status = CASE WHEN status = 'grace' THEN status ELSE 'cancelled' END,
             cancel_at_period_end = true, cancelled_at = coalesce(cancelled_at, now()),
             cancel_reasons = ${reasons}::text[], scheduled_plan_code = NULL,
             scheduled_change_at = NULL, latest_event_at = now(), updated_at = now()
       WHERE id = ${held.id}::uuid`;
    await tx`
      INSERT INTO subscription_events (subscription_id, event, from_plan, occurred_at, details)
      VALUES (${held.id}::uuid, 'cancel_scheduled', ${held.plan}, now(),
              ${JSON.stringify({ store: 'flutterwave', reasons, requested_by: data.requested_by ?? null })}::jsonb)`;
    return member;
  }
  const plan = data.plan === 'premium' || data.plan === 'gold' ? data.plan : null;
  if (!plan || plan === held.plan) throw new BillingSyncRefusal('unreadable_event');
  await tx`
    UPDATE subscriptions
       SET cancel_at_period_end = true, scheduled_plan_code = ${plan},
           scheduled_change_at = current_period_end, latest_event_at = now(), updated_at = now()
     WHERE id = ${held.id}::uuid`;
  await tx`
    INSERT INTO subscription_events (subscription_id, event, from_plan, to_plan, occurred_at, details)
    VALUES (${held.id}::uuid, 'downgrade_scheduled', ${held.plan}, ${plan}, now(),
            ${JSON.stringify({ store: 'flutterwave', effective_at: held.ends, requested_by: data.requested_by ?? null })}::jsonb)`;
  return member;
};

/**
 * Stops a Flutterwave subscription: an upgraded plan's old one, or one a refused payment started.
 * Tried with the address the payment was made with, else the member's current one.
 */
const applyStop = async (
  tx: Tx,
  client: FlutterwaveClient,
  data: NonNullable<StoredFlutterwaveEvent['data']>,
): Promise<string> => {
  const id =
    typeof data.provider_subscription_id === 'string'
      ? flutterwaveId(data.provider_subscription_id)
      : null;
  if (!id || typeof data.member_id !== 'string') throw new BillingSyncRefusal('unreadable_event');
  const email =
    typeof data.customer_email === 'string'
      ? data.customer_email
      : await emailOf(tx, data.member_id);
  await client.cancelSubscription(id, email);
  return data.member_id;
};

// `admin_request`: an A19 admin's cancel (P-0875; migration 0254).
const CANCEL_REASONS = new Set(['cost', 'met', 'few', 'break', 'unsafe', 'other', 'admin_request']);

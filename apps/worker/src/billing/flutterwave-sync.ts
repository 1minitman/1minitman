import {
  mismatchOf,
  type FlutterwaveClient,
  type FlutterwaveEnvironment,
  type VerifiedPayment,
} from '@1minitman/billing';
import type postgres from 'postgres';
import { BillingSyncRefusal, memberOf } from './sync-common';

// `billing.sync` for Flutterwave (MOD-10-API-04a, P-0512; plan §4.1, rules 1, 3, 4, 19; TRX-302;
// GAP-MOD10-48). A stored Flutterwave event (the webhook, or the verify route's hand-off) names
// only our reference. Flutterwave is asked about it again; who and what it is for comes from the
// `meta` we set at checkout, and the payment counts only when its status, reference, amount,
// currency, member and environment all match. One transactions row per reference, so the webhook
// and the hand-off, in either order or at once, apply it once.

type Tx = postgres.TransactionSql;

/** The statuses `uq_subs_one_live` counts as live (rule 5; `on_hold` included, OD-37). */
const LIVE = ['trialing', 'active', 'grace', 'on_hold', 'cancelled', 'paused'];

interface PriceRow {
  price_id: string;
  product_id: number;
  amount: number;
  kind: string;
  plan_code: 'premium' | 'gold' | null;
}

/** Flutterwave's payment type, in our `pay_method_t`. */
const methodOf = (paymentType: string | null) => {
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
  payload: { data?: { tx_ref?: unknown } },
  now: Date,
): Promise<string> => {
  const txRef = payload.data?.tx_ref;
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
  const mismatch = mismatchOf(
    {
      txRef,
      amountUsdCents: price.amount,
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

  if (mismatch === 'status') {
    // Declined or abandoned: kept for the member's history, nothing granted.
    await tx`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                failure_code, environment)
      VALUES (${member}::uuid, ${price.product_id}, ${price.price_id}::uuid, 'flutterwave',
              ${verified.id}, ${key}, 'purchase', 'failed', ${price.amount},
              ${methodOf(verified.paymentType)}, ${verified.status.slice(0, 40)}, ${environment})
      ON CONFLICT (idempotency_key) DO NOTHING`;
    return member;
  }
  if (mismatch) throw new BillingSyncRefusal(`payment_mismatch_${mismatch}`);

  const oneOff = price.kind === 'one_off';
  const card = verified.card;
  const [paid] = await tx<{ id: string }[]>`
    INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                              idempotency_key, kind, status, amount_usd_cents, payment_method,
                              card_brand, card_last4, occurred_at, environment,
                              fulfilment_pending_at)
    VALUES (${member}::uuid, ${price.product_id}, ${price.price_id}::uuid, 'flutterwave',
            ${verified.id}, ${key}, 'purchase', 'succeeded', ${price.amount},
            ${methodOf(verified.paymentType)}, ${card?.brand?.slice(0, 20) ?? null},
            ${card?.last4 ?? null}, ${startOf(verified, now)}::timestamptz, ${environment},
            ${oneOff ? now.toISOString() : null}::timestamptz)
    ON CONFLICT (idempotency_key) DO UPDATE
       SET provider_transaction_id = EXCLUDED.provider_transaction_id, status = 'succeeded',
           payment_method = EXCLUDED.payment_method, card_brand = EXCLUDED.card_brand,
           card_last4 = EXCLUDED.card_last4, occurred_at = EXCLUDED.occurred_at,
           failure_code = NULL, fulfilment_pending_at = EXCLUDED.fulfilment_pending_at
     WHERE transactions.status = 'failed'
    RETURNING id::text AS id`;
  // Applied already, by the other copy of this event. A failed attempt on the same reference is
  // replaced by the paid retry (the hosted page keeps the reference), never the reverse.
  if (!paid) return member;
  // Rule 1 and GAP-MOD10-29: a Black Badge waits for the BadgePayment adapter.
  if (oneOff || !price.plan_code) return member;

  const subscriptionId = (await client.subscriptionOf(verified.id)) ?? `fw-tx:${verified.id}`;
  const start = startOf(verified, now);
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
    await tx`
      UPDATE transactions SET failure_code = 'subscription_exists', fulfilment_pending_at = now()
       WHERE id = ${paid.id}::uuid`;
    return member;
  }
  await tx`UPDATE transactions SET subscription_id = ${sub.id}::uuid WHERE id = ${paid.id}::uuid`;
  await tx`
    INSERT INTO subscription_events (subscription_id, event, to_plan, occurred_at, details)
    VALUES (${sub.id}::uuid, 'created', ${price.plan_code}, now(),
            ${JSON.stringify({ store: 'flutterwave', environment })}::jsonb)`;
  if (card) await saveCard(tx, member, card);
  // Rule 4: through the entitlement service.
  await tx`
    SELECT grant_entitlement(${member}::uuid, 'subscription'::grant_source_t, ${sub.id}::uuid,
                             ${price.plan_code}::plan_t, ${start}::timestamptz,
                             ${sub.ends}::timestamptz, 'flutterwave:charge.completed'::text)`;
  return member;
};

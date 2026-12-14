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
  const price = await priceOf(tx, verified.priceId);
  const [user] = await tx<{ email: string | null }[]>`
    SELECT email::text AS email FROM users WHERE id = ${member}::uuid`;
  const mismatch = mismatchOf(
    {
      txRef,
      amountUsdCents: price.amount,
      memberEmail: user?.email ?? '',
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
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id::text AS id`;
  // Applied already, by the other copy of this event.
  if (!paid) return member;
  // Rule 1 and GAP-MOD10-29: a Black Badge waits for the BadgePayment adapter.
  if (oneOff || !price.plan_code) return member;

  const subscriptionId = (await client.subscriptionOf(verified.id)) ?? `fw-tx:${verified.id}`;
  const start = startOf(verified, now);
  const [sub] = await tx<{ id: string; ends: string }[]>`
    INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                               environment, status, current_period_start, current_period_end,
                               latest_event_at)
    VALUES (${member}::uuid, ${price.plan_code}, ${price.price_id}::uuid, 'flutterwave',
            ${subscriptionId}, ${environment}, 'active', ${start}::timestamptz,
            ${start}::timestamptz + interval '1 month', now())
    RETURNING id::text AS id, current_period_end::text AS ends`;
  await tx`UPDATE transactions SET subscription_id = ${sub!.id}::uuid WHERE id = ${paid.id}::uuid`;
  await tx`
    INSERT INTO subscription_events (subscription_id, event, to_plan, occurred_at, details)
    VALUES (${sub!.id}::uuid, 'created', ${price.plan_code}, now(),
            ${JSON.stringify({ store: 'flutterwave', environment })}::jsonb)`;
  if (card) {
    // Rule 19: Flutterwave's token and the masked card only.
    const { month, year } = expiryOf(card.expiry);
    await tx`
      INSERT INTO payment_methods (user_id, provider, provider_token_ref, method, card_brand,
                                   card_last4, exp_month, exp_year)
      VALUES (${member}::uuid, 'flutterwave', ${card.token}, 'card',
              ${card.brand?.slice(0, 20) ?? null}, ${card.last4}, ${month}, ${year})
      ON CONFLICT (provider, provider_token_ref) DO NOTHING`;
  }
  // Rule 4: through the entitlement service.
  await tx`
    SELECT grant_entitlement(${member}::uuid, 'subscription'::grant_source_t, ${sub!.id}::uuid,
                             ${price.plan_code}::plan_t, ${start}::timestamptz,
                             ${sub!.ends}::timestamptz, 'flutterwave:charge.completed'::text)`;
  return member;
};

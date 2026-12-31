import type {
  FlutterwaveClient,
  FlutterwaveEnvironment,
  VerifiedPayment,
} from '@1minitman/billing';
import type postgres from 'postgres';
import { methodOf, queueStop, saveCard } from './flutterwave-sync';
import { parseGraceDays } from './grace';
import { unconfirmedGrace } from './renewal-unconfirmed';
import { BillingSyncRefusal, termsAcceptedAt } from './sync-common';

// P-1292 (TRX-1066; GAP-MOD10-124; plan §4.3 rules 3, 4, 9): Flutterwave's own recurring charges on
// a web plan. A first charge made with a payment plan subscribes the customer, and Flutterwave then
// charges the card every cycle by itself and sends `charge.completed` for each attempt. Its
// documentation shows a recurring charge with a reference of its own, no `meta` and no subscription
// id, so nothing in the body is believed or used to classify it:
//   1. the charge is verified by Flutterwave's transaction id (rule 3);
//   2. it is recurring unless it is the first payment of one of our checkouts (our ledger decides);
//   3. it is matched to our row by Flutterwave's subscription id, else the earlier charge on a reused
//      reference, else the customer's active subscriptions, else our own stop list; more than one
//      candidate is never guessed between;
//   4. it is applied once, keyed on the charge id.
// The design study and its eight rulings (coordinator, 30 Dec 2026) are P-1292's entry. Every payload
// shape here comes from Flutterwave's documentation and waits for the owner's sandbox run (A4).

type Tx = postgres.TransactionSql;

/** Our checkout reference (`web-checkout.ts`: `fw.<uuid>`). */
const OUR_REFERENCE = /^fw\.[0-9a-f-]{36}$/i;

/** The money row key of a recurring charge: the charge id, since a reference may repeat. */
const chargeKey = (chargeId: string) => `flutterwave:charge:${chargeId}`;

/** Why a recurring charge could not be applied; the event is parked and alerted once. */
export type RenewalParkCode = 'renewal_unmatched' | 'renewal_ambiguous' | 'renewal_mismatch';

/** A charge Flutterwave still reports as in progress: retried, never refused. */
export class RenewalPendingError extends Error {
  override readonly name = 'RenewalPendingError';
}

/**
 * Whether a stored `charge.completed` is a recurring charge rather than our checkout's first
 * payment: a reference that is not ours or is missing, or ours but already paid by another charge.
 */
export const isRecurringCharge = async (tx: Tx, txRef: unknown, chargeId: string) => {
  if (typeof txRef !== 'string' || !OUR_REFERENCE.test(txRef)) return true;
  const [used] = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM transactions
     WHERE idempotency_key = ${`flutterwave:${txRef}`} AND status = 'succeeded'
       AND provider_transaction_id <> ${chargeId}`;
  return Boolean(used);
};

interface RenewalRow {
  id: string;
  user_id: string;
  plan: 'premium' | 'gold';
  price_id: string;
  product_id: number;
  price_amount: number;
  status: string;
  cancel_at_period_end: boolean;
  provider_subscription_id: string | null;
  period_start: string;
  period_end: string;
}

const ROW = (tx: Tx) => tx`
  s.id::text AS id, s.user_id::text AS user_id, s.plan_code::text AS plan, s.price_id::text AS price_id,
  p.product_id, p.amount_usd_cents::int AS price_amount, s.status::text AS status,
  s.cancel_at_period_end, s.provider_subscription_id,
  s.current_period_start::text AS period_start, s.current_period_end::text AS period_end`;

type Match =
  | { kind: 'row'; id: string; member: string }
  | { kind: 'stopped'; member: string; subscriptionId: string }
  | { kind: 'ambiguous' }
  | { kind: 'none' };

/** Our rows with one of these Flutterwave subscription ids. */
const rowsWith = (tx: Tx, ids: string[]) =>
  ids.length === 0
    ? Promise.resolve([] as { id: string; member: string }[])
    : tx<{ id: string; member: string }[]>`
        SELECT id::text AS id, user_id::text AS member FROM subscriptions
         WHERE provider = 'flutterwave' AND provider_subscription_id IN ${tx(ids)}`;

/**
 * The row a recurring charge renews, in the ruled order; the first step that gives exactly one row
 * wins, a step that gives several stops the search (ambiguous).
 */
const matchCharge = async (
  tx: Tx,
  client: FlutterwaveClient,
  verified: VerifiedPayment,
): Promise<Match> => {
  // 1. Flutterwave's subscription id for the charge (D9's `transaction_id` filter; A4).
  const subscriptionId = await client.subscriptionOf(verified.id);
  if (subscriptionId) {
    const rows = await rowsWith(tx, [subscriptionId]);
    if (rows.length === 1) return { kind: 'row', ...rows[0]! };
  }
  // 2. Our reference reused by Flutterwave: the row its first charge paid for.
  if (OUR_REFERENCE.test(verified.txRef)) {
    const [earlier] = await tx<{ id: string; member: string }[]>`
      SELECT s.id::text AS id, s.user_id::text AS member
        FROM transactions t JOIN subscriptions s ON s.id = t.subscription_id
       WHERE t.idempotency_key = ${`flutterwave:${verified.txRef}`} AND t.status = 'succeeded'
         AND s.provider = 'flutterwave'`;
    if (earlier) return { kind: 'row', ...earlier };
  }
  // 3. The customer's active subscriptions at Flutterwave (a subscription is tied to the e-mail it
  //    started with, D1), narrowed to ours.
  if (verified.customerEmail) {
    const ids = await client.subscriptionIdsOf(verified.customerEmail, 'active');
    const rows = await rowsWith(tx, ids);
    if (rows.length === 1) return { kind: 'row', ...rows[0]! };
    if (rows.length > 1) return { kind: 'ambiguous' };
  }
  // 4. A subscription we stopped (an upgrade's old one, or one a refused payment started).
  if (subscriptionId) {
    const [stop] = await tx<{ member: string | null }[]>`
      SELECT payload -> 'data' ->> 'member_id' AS member FROM webhook_events
       WHERE provider = 'flutterwave' AND event_id = ${`stop:${subscriptionId}`}`;
    if (stop?.member) return { kind: 'stopped', member: stop.member, subscriptionId };
  }
  return { kind: 'none' };
};

/** One recurring charge's money row, once per charge id. A paid retry replaces a failed copy. */
const recordCharge = async (
  tx: Tx,
  input: {
    member: string;
    subscriptionId: string | null;
    productId: number;
    priceId: string;
    verified: VerifiedPayment;
    environment: FlutterwaveEnvironment;
    paid: boolean;
    failureCode: string | null;
    pending: boolean;
    now: Date;
  },
) => {
  const { verified } = input;
  const at = verified.createdAt ?? input.now.toISOString();
  const card = verified.card;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO transactions (user_id, subscription_id, product_id, price_id, provider,
                              provider_transaction_id, idempotency_key, kind, status,
                              amount_usd_cents, payment_method, card_brand, card_last4, occurred_at,
                              environment, failure_code, fulfilment_pending_at, terms_document_id)
    VALUES (${input.member}::uuid, ${input.subscriptionId}::uuid, ${input.productId},
            ${input.priceId}::uuid, 'flutterwave', ${verified.id}, ${chargeKey(verified.id)},
            'renewal', ${input.paid ? 'succeeded' : 'failed'}, ${verified.amountUsdCents},
            ${methodOf(verified.paymentType)}, ${card?.brand?.slice(0, 20) ?? null},
            ${card?.last4 ?? null}, ${at}::timestamptz, ${input.environment},
            ${input.failureCode?.slice(0, 40) ?? null},
            ${input.pending ? input.now.toISOString() : null}::timestamptz,
            ${termsAcceptedAt(tx, input.member, at)})
    ON CONFLICT (idempotency_key) DO UPDATE
       SET status = EXCLUDED.status, failure_code = EXCLUDED.failure_code,
           fulfilment_pending_at = EXCLUDED.fulfilment_pending_at,
           subscription_id = EXCLUDED.subscription_id, occurred_at = EXCLUDED.occurred_at,
           card_brand = EXCLUDED.card_brand, card_last4 = EXCLUDED.card_last4
     WHERE transactions.status = 'failed' AND EXCLUDED.status = 'succeeded'
    RETURNING id::text AS id`;
  return row ?? null;
};

/** `billing.web_renewal_buffer_hours`: a whole number from 0 to 72, or the run fails (no guess). */
export const parseBufferHours = (value: unknown): number => {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 72) {
    return value;
  }
  throw new Error('billing.web_renewal_buffer_hours must be a whole number of hours from 0 to 72');
};

/**
 * Access past a web plan's period end (ruling 5): Flutterwave charges near its own due date and its
 * webhook arrives after, so without it a paying member would drop to Free for a while each month.
 * Access only: the period itself is unchanged, and a cancel or downgrade ends access at the period
 * end (`billing.period_end` revokes the grant).
 */
export const webAccessEnd = async (tx: Tx, periodEnd: string): Promise<string> => {
  const [row] = await tx<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = 'billing.web_renewal_buffer_hours'`;
  if (!row) throw new Error('billing.web_renewal_buffer_hours is missing');
  const hours = parseBufferHours(row.value);
  const [end] = await tx<{ at: string }[]>`
    SELECT (${periodEnd}::timestamptz + make_interval(hours => ${hours}))::text AS at`;
  return end!.at;
};

const graceDaysIn = async (tx: Tx): Promise<number> => {
  const [row] = await tx<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = 'billing.grace_days'`;
  if (!row) throw new Error('billing.grace_days is missing');
  return parseGraceDays(row.value);
};

/**
 * Replace-then-revoke (rule 4, as RevenueCat's sync does): the new grant first, then every other
 * live grant of the row, so the member never passes through Free.
 */
const replaceGrant = async (
  tx: Tx,
  input: {
    member: string;
    rowId: string;
    plan: string;
    starts: string | null;
    ends: string;
    reason: string;
  },
) => {
  const [granted] = await tx<{ id: string }[]>`
    SELECT grant_entitlement(${input.member}::uuid, 'subscription'::grant_source_t,
                             ${input.rowId}::uuid, ${input.plan}::plan_t,
                             ${input.starts}::timestamptz, ${input.ends}::timestamptz,
                             ${input.reason}::text)::text AS id`;
  const stale = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM entitlement_grants
     WHERE source = 'subscription' AND source_id = ${input.rowId}::uuid AND revoked_at IS NULL
       AND id::text <> ${granted!.id}`;
  for (const grant of stale) {
    await tx`SELECT revoke_entitlement(${grant.id}::uuid, ${input.reason}::text)`;
  }
};

/**
 * A web plan into grace (rule 9): `billing.grace_days` of full access from the period end (ruling
 * 6), so a late webhook never shortens it. `billing.grace` reminds on days 1, 4 and 6 and lapses it.
 */
const enterGrace = async (tx: Tx, row: RenewalRow, details: Record<string, unknown>) => {
  const days = await graceDaysIn(tx);
  const [moved] = await tx<{ ends: string }[]>`
    UPDATE subscriptions
       SET status = 'grace',
           grace_ends_at = current_period_end + make_interval(days => ${days}),
           latest_event_at = now(), updated_at = now()
     WHERE id = ${row.id}::uuid
    RETURNING grace_ends_at::text AS ends`;
  await tx`
    INSERT INTO subscription_events (subscription_id, event, from_plan, occurred_at, details)
    VALUES (${row.id}::uuid, 'grace_started', ${row.plan}, now(),
            ${JSON.stringify({ store: 'flutterwave', ...details })}::jsonb)`;
  await replaceGrant(tx, {
    member: row.user_id,
    rowId: row.id,
    plan: row.plan,
    starts: null,
    ends: moved!.ends,
    reason: 'flutterwave:grace',
  });
};

/** The row, locked; the member's billing lock is taken first (as every Flutterwave writer does). */
const lockedRow = async (tx: Tx, rowId: string, member: string) => {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`billing.member:${member}`}, 0))`;
  const [row] = await tx<RenewalRow[]>`
    SELECT ${ROW(tx)} FROM subscriptions s JOIN prices p ON p.id = s.price_id
     WHERE s.id = ${rowId}::uuid FOR UPDATE OF s`;
  return row ?? null;
};

/**
 * The member of a charge already recorded, when this answer adds nothing: a paid charge recorded
 * paid, or a declined one recorded at all. A paid answer for a charge recorded as declined goes on.
 */
const appliedAlready = async (tx: Tx, chargeId: string, paid: boolean) => {
  const [known] = await tx<{ member: string; status: string }[]>`
    SELECT user_id::text AS member, status::text AS status FROM transactions
     WHERE provider = 'flutterwave' AND provider_transaction_id = ${chargeId}
     ORDER BY (status = 'succeeded') DESC LIMIT 1`;
  return known && (known.status === 'succeeded' || !paid) ? known.member : null;
};

const ENDED = new Set(['cancelled', 'lapsed', 'refunded', 'revoked']);

/**
 * Applies one recurring Flutterwave charge; answers the member it concerned, or null when no member
 * could be found (the event is then parked and alerted, with no money row: `transactions.user_id`
 * is required). `onParked` is told when an admin must settle it.
 */
export const applyRecurringCharge = async (
  tx: Tx,
  client: FlutterwaveClient,
  deployment: FlutterwaveEnvironment,
  chargeId: string,
  now: Date,
  onParked: (code: RenewalParkCode) => void,
): Promise<string | null | { firstPayment: string }> => {
  // Rule 3: Flutterwave is asked again, by the charge's own id.
  const verified = await client.verifyById(chargeId);
  if (!verified) throw new BillingSyncRefusal('not_in_provider_state');
  // One of our checkouts' first payments (a backstop hand-off can find it before the checkout's own
  // hand-off runs, a Black Badge among them): it is applied by the checkout path, keyed on its
  // reference, never as a renewal (reviewer, #1239).
  if (!(await isRecurringCharge(tx, verified.txRef, verified.id))) {
    return { firstPayment: verified.txRef };
  }
  // A sandbox charge never counts in production, nor the reverse (as for every payment).
  if (client.environment !== deployment)
    throw new BillingSyncRefusal('payment_mismatch_environment');
  const paid = verified.status === 'successful';
  if (!paid && verified.status !== 'failed') throw new RenewalPendingError(verified.status);
  const environment = client.environment;

  // Applied already (webhook and poller, or a repeated webhook): once per charge id.
  const known = await appliedAlready(tx, verified.id, paid);
  if (known) return known;

  const match = await matchCharge(tx, client, verified);
  if (match.kind === 'none' || match.kind === 'ambiguous') {
    // A declined charge we cannot place costs the member nothing: nothing to settle.
    if (!paid) return null;
    onParked(match.kind === 'none' ? 'renewal_unmatched' : 'renewal_ambiguous');
    return null;
  }
  if (match.kind === 'stopped') {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`billing.member:${match.member}`}, 0))`;
    if (await appliedAlready(tx, verified.id, paid)) return match.member;
    // The member's latest web plan names the product and price the money row needs.
    const [last] = await tx<{ product_id: number; price_id: string }[]>`
      SELECT p.product_id, s.price_id::text AS price_id
        FROM subscriptions s JOIN prices p ON p.id = s.price_id
       WHERE s.user_id = ${match.member}::uuid AND s.provider = 'flutterwave'
       ORDER BY s.created_at DESC LIMIT 1`;
    if (!last) {
      if (paid) onParked('renewal_unmatched');
      return null;
    }
    await recordCharge(tx, {
      member: match.member,
      subscriptionId: null,
      productId: last.product_id,
      priceId: last.price_id,
      verified,
      environment,
      paid,
      failureCode: paid ? 'subscription_ended' : verified.status,
      pending: paid,
      now,
    });
    return match.member;
  }

  const row = await lockedRow(tx, match.id, match.member);
  if (!row) throw new BillingSyncRefusal('subscription_not_live');
  // Asked again under the member's lock: another copy (the webhook and the backstop at once) may
  // have applied it while this one waited.
  if (await appliedAlready(tx, verified.id, paid)) return row.user_id;
  const base = {
    member: row.user_id,
    subscriptionId: row.id,
    productId: row.product_id,
    priceId: row.price_id,
    verified,
    environment,
    now,
  };

  // A plan that has ended or is ending (cancel, downgrade, lapse): P-1285's guard. A charge made
  // before our cancel reached Flutterwave is recorded for an admin refund too (ruling 3); nothing
  // refunds by itself, and the subscription is stopped again.
  if (row.cancel_at_period_end || ENDED.has(row.status)) {
    await recordCharge(tx, {
      ...base,
      paid,
      failureCode: paid ? 'subscription_ended' : verified.status,
      pending: paid,
    });
    if (paid)
      await queueStop(tx, row.provider_subscription_id, row.user_id, verified.customerEmail);
    return row.user_id;
  }
  // Paused (a suspension or the member's own pause) or any other state a renewal does not fit.
  if (row.status !== 'active' && row.status !== 'grace') {
    await recordCharge(tx, {
      ...base,
      paid,
      failureCode: paid ? 'renewal_unmatched' : verified.status,
      pending: paid,
    });
    if (paid) onParked('renewal_unmatched');
    return row.user_id;
  }

  if (!paid) {
    // Rule 9: the first failed renewal starts grace; Flutterwave's own retries (D5) add rows only.
    await recordCharge(tx, { ...base, paid, failureCode: verified.status, pending: false });
    if (row.status === 'active') {
      await enterGrace(tx, row, { charge: verified.id });
    }
    return row.user_id;
  }

  // Ruling 4: a charge that differs from the row's price (or is not in USD) is held for an admin;
  // the member has paid, so it is recorded, and the period is not extended.
  if (verified.currency !== 'USD' || verified.amountUsdCents !== row.price_amount) {
    await recordCharge(tx, { ...base, paid, failureCode: 'renewal_mismatch', pending: true });
    onParked('renewal_mismatch');
    return row.user_id;
  }

  const [period] = await tx<{ starts: string; ends: string }[]>`
    UPDATE subscriptions
       SET current_period_start = greatest(current_period_end,
                                           ${verified.createdAt ?? now.toISOString()}::timestamptz),
           current_period_end = greatest(current_period_end,
                                         ${verified.createdAt ?? now.toISOString()}::timestamptz)
                                + interval '1 month',
           status = 'active', grace_ends_at = NULL, latest_event_at = now(), updated_at = now()
     WHERE id = ${row.id}::uuid
    RETURNING current_period_start::text AS starts, current_period_end::text AS ends`;
  await recordCharge(tx, { ...base, paid, failureCode: null, pending: false });
  await tx`
    INSERT INTO subscription_events (subscription_id, event, from_plan, to_plan, occurred_at, details)
    VALUES (${row.id}::uuid, ${row.status === 'grace' ? 'recovered' : 'renewed'}, ${row.plan},
            ${row.plan}, now(),
            ${JSON.stringify({ store: 'flutterwave', environment, charge: verified.id, period_end: period!.ends })}::jsonb)`;
  if (verified.card) await saveCard(tx, row.user_id, verified.card);
  await replaceGrant(tx, {
    member: row.user_id,
    rowId: row.id,
    plan: row.plan,
    starts: period!.starts,
    ends: await webAccessEnd(tx, period!.ends),
    reason: 'flutterwave:renewal',
  });
  return row.user_id;
};

/**
 * `billing.renewal_watch`'s hand-off for a renewal that never came: the period ended, Flutterwave
 * shows the subscription cancelled and no charge was found. Grace starts, as for a failed charge,
 * only if the row is still the same active, not-ending period.
 */
export const applyMissedRenewal = async (
  tx: Tx,
  data: {
    member_id?: unknown;
    subscription_id?: unknown;
    period_end?: unknown;
    reason?: unknown;
  },
): Promise<string> => {
  const member = typeof data.member_id === 'string' ? data.member_id : null;
  const rowId = typeof data.subscription_id === 'string' ? data.subscription_id : null;
  if (!member || !rowId || typeof data.period_end !== 'string') {
    throw new BillingSyncRefusal('unreadable_event');
  }
  const row = await lockedRow(tx, rowId, member);
  if (!row || row.user_id !== member) throw new BillingSyncRefusal('subscription_not_live');
  const [same] = await tx<{ same: boolean }[]>`
    SELECT ${row.period_end}::timestamptz = ${data.period_end}::timestamptz AS same`;
  if (data.reason === 'renewal_confirmed') {
    // P-1313: Flutterwave has now answered, with no charge, for a row that went into grace without
    // being asked (`renewal_unconfirmed`); recorded once, so `billing.grace` may end it.
    if (row.status === 'grace' && same?.same) {
      const [unconfirmed] = await tx<{ id: string }[]>`
        SELECT s.id::text AS id FROM subscriptions s
         WHERE s.id = ${row.id}::uuid AND ${unconfirmedGrace(tx)}`;
      if (unconfirmed) {
        await tx`
          INSERT INTO subscription_events (subscription_id, event, from_plan, occurred_at, details)
          VALUES (${row.id}::uuid, 'billing_issue', ${row.plan}, now(),
                  ${JSON.stringify({ store: 'flutterwave', reason: 'renewal_confirmed' })}::jsonb)`;
      }
    }
    return member;
  }
  if (row.status === 'active' && !row.cancel_at_period_end && same?.same) {
    // `renewal_missed`: Flutterwave cancelled it with no charge; `renewal_silent`: no charge by the
    // period end and the buffer while Flutterwave still shows it active (ruling 9);
    // `renewal_unconfirmed`: the same, but Flutterwave could not be asked (P-1313).
    await enterGrace(tx, row, {
      reason:
        data.reason === 'renewal_silent' || data.reason === 'renewal_unconfirmed'
          ? data.reason
          : 'renewal_missed',
    });
  }
  return member;
};

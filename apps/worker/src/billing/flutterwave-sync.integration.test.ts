import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  FlutterwaveQueryError,
  type FlutterwaveClient,
  type VerifiedPayment,
} from '@1minitman/billing';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { expiryOf } from './flutterwave-sync';
import { runBillingPeriodEnd } from './period-end';
import { retryFailedWebhooks } from './webhooks-retry';
import { STATE_CONFLICTS_ALERT_PER_DAY, syncRevenueCatEvents } from './revenuecat-sync';
import type { FailureNotifier, JobFailure } from '../platform/failure-notifier';
import { eventLockForTests } from './event-lock-test-support';

const eventLock = eventLockForTests();

// MOD-10-API-04a (P-0512; rules 1, 3, 4, 19; TRX-302; GAP-MOD10-48) on PostgreSQL with 0115's
// grant functions: a Flutterwave payment, asked about again through a fake client, applied once
// whichever of its webhook and the verify hand-off arrives first, or both at once.

// The payments' calendar, moved with the clock (P-1391): written around 24 Dec 2026, a payment's
// `createdAt` starts its month-long period, and the plan is read against the database's `now()`,
// so a fixed 14 Dec payment lapsed the asserted Premium on 15 Jan 2027. Each payment date keeps its
// distance from 24 Dec noon, replayed from the current hour.
const WRITTEN_AT = Date.parse('2026-12-24T12:00:00Z');
const HOUR_NOW = Math.floor(Date.now() / 3_600_000) * 3_600_000;
/** `iso` of the payments' calendar, at the same distance from now as it was from WRITTEN_AT. */
const at = (iso: string) => new Date(Date.parse(iso) - WRITTEN_AT + HOUR_NOW).toISOString();

describe.skipIf(!databaseTestsReady || !migrationUrl)('billing.sync for Flutterwave', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const events: string[] = [];
  const documents: string[] = [];
  const payments = new Map<string, VerifiedPayment>();
  const flutterwave: FlutterwaveClient = {
    environment: 'sandbox',
    createPaymentLink: () => Promise.reject(new Error('not used')),
    verifyByReference: (ref) => Promise.resolve(payments.get(ref) ?? null),
    // Flutterwave's subscription ids are integers.
    subscriptionOf: (id) => Promise.resolve(`9${id}`),
    // P-1292: recurring charges are verified by id; nothing is listed unless a test says so.
    verifyById: (id) =>
      Promise.resolve([...payments.values()].find((payment) => payment.id === id) ?? null),
    subscriptionIdsOf: () => Promise.resolve([]),
    chargeIdsOf: () => Promise.resolve([]),
    cancelSubscription: (id, email) => {
      if (cancelFails) return Promise.reject(new FlutterwaveQueryError(500));
      cancelled.push(id);
      cancelledFor.push(email ?? null);
      return Promise.resolve();
    },
  };
  const cancelled: string[] = [];
  const cancelledFor: (string | null)[] = [];
  let cancelFails = false;
  const revenueCat = { subscriber: () => Promise.resolve(null) };
  const logger = recordingLogger();
  let prices: Record<string, string> = {};

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
    const rows = await worker.sql<{ code: string; id: string }[]>`
      SELECT p.code, pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE pr.provider = 'flutterwave' AND pr.valid_to IS NULL`;
    prices = Object.fromEntries(rows.map((r) => [r.code, r.id]));
  });
  afterAll(async () => {
    await eventLock.close();
    if (members.length > 0) {
      const ids = members;
      await owner`DELETE FROM payment_methods WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
      // P-0535's evidence: consent_records is append-only, cleared as preferences' test does.
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${ids}::uuid[])`;
      });
      await owner`DELETE FROM devices WHERE user_id = ANY(${ids}::uuid[])`;
      if (documents.length > 0)
        await owner`DELETE FROM legal_documents WHERE id = ANY(${documents}::uuid[])`;
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                    (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM trials WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    if (events.length > 0)
      await owner`DELETE FROM webhook_events WHERE id = ANY(${events}::uuid[])`;
    await owner.end();
    await worker.close();
  });

  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`fws-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    await setMemberRoleForTest(id, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    return id;
  };
  const paid = (
    user: string,
    product: string,
    cents: number,
    extra: Partial<VerifiedPayment> = {},
  ) => {
    const txRef = `fw.${crypto.randomUUID()}`;
    payments.set(txRef, {
      id: String(Math.floor(Math.random() * 1e9)),
      txRef,
      status: 'successful',
      amountUsdCents: cents,
      currency: 'USD',
      customerEmail: `FWS-${user}@example.invalid`,
      paymentType: 'card',
      card: { token: `flw-t1-${txRef}`, last4: '4081', brand: 'VISA', expiry: '09/31' },
      memberId: user,
      priceId: prices[product]!,
      createdAt: at('2026-12-14T10:00:00.000Z'),
      ...extra,
    });
    return txRef;
  };
  /** A stored event for a reference: the webhook's, or the verify route's hand-off. */
  const stored = async (txRef: string, from: 'webhook' | 'verify') => {
    const flw = payments.get(txRef)?.id ?? '0';
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${from === 'verify' ? `verify:${txRef}` : `charge.completed:${flw}:${txRef}`},
              'charge.completed', true,
              ${JSON.stringify({ event: 'charge.completed', data: { id: flw, tx_ref: txRef } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(row!.id);
    return row!.id;
  };
  const run = (
    ids: string[],
    over: { client?: FlutterwaveClient | null; deployment?: 'sandbox' | 'production' } = {},
  ) =>
    syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat,
        flutterwave: over.client === undefined ? flutterwave : over.client,
        deployment: over.deployment ?? 'sandbox',
        logger,
        notify: () => Promise.resolve(),
      },
      { onlyEvents: ids },
    );
  const state = async (user: string) => {
    const money = await worker.sql<
      { status: string; cents: number; pending: boolean; last4: string | null }[]
    >`
      SELECT status::text AS status, amount_usd_cents::int AS cents,
             fulfilment_pending_at IS NOT NULL AS pending, card_last4 AS last4
        FROM transactions WHERE user_id = ${user}::uuid ORDER BY created_at, id`;
    const grants = await worker.sql<{ plan: string }[]>`
      SELECT plan_code::text AS plan FROM entitlement_grants
       WHERE user_id = ${user}::uuid AND source = 'subscription' AND revoked_at IS NULL`;
    const [u] = await worker.sql<
      { plan: string }[]
    >`SELECT plan::text AS plan FROM users WHERE id = ${user}::uuid`;
    const subs = await worker.sql<{ status: string; plan: string }[]>`
      SELECT status::text AS status, plan_code::text AS plan FROM subscriptions WHERE user_id = ${user}::uuid`;
    const cards = await worker.sql<{ last4: string; month: number; year: number }[]>`
      SELECT card_last4 AS last4, exp_month AS month, exp_year AS year
        FROM payment_methods WHERE user_id = ${user}::uuid`;
    return {
      money: money.map((m) => ({ ...m })),
      grants: grants.map((g) => g.plan),
      plan: u!.plan,
      subs: subs.map((s) => ({ ...s })),
      cards: cards.map((c) => ({ ...c })),
    };
  };
  const eventRow = async (id: string) =>
    (
      await worker.sql<{ status: string; log: { error: string }[] }[]>`
        SELECT status, attempt_log AS log FROM webhook_events WHERE id = ${id}::uuid`
    )[0]!;

  test('a plan, paid on the web: subscription, token, grant; the webhook and the hand-off apply it once', async () => {
    const user = await member();
    const ref = paid(user, 'premium_monthly', 250);
    const webhook = await stored(ref, 'webhook');
    const handOff = await stored(ref, 'verify');
    expect(await run([handOff])).toEqual({ processed: 1, failed: 0, waiting: false });
    expect(await run([webhook])).toEqual({ processed: 1, failed: 0, waiting: false });
    const now = await state(user);
    expect(now.money).toEqual([{ status: 'succeeded', cents: 250, pending: false, last4: '4081' }]);
    expect(now.subs).toEqual([{ status: 'active', plan: 'premium' }]);
    expect(now.grants).toEqual(['premium']);
    expect(now.plan).toBe('premium');
    expect(now.cards).toEqual([{ last4: '4081', month: 9, year: 2031 }]);
  });

  test('the two copies at once still apply it once', async () => {
    const user = await member();
    const ref = paid(user, 'premium_monthly', 250);
    const a = await stored(ref, 'webhook');
    const b = await stored(ref, 'verify');
    const outcomes = await Promise.all([run([a]), run([b])]);
    expect(outcomes.map((o) => o.processed + o.failed)).toEqual([1, 1]);
    const now = await state(user);
    expect(now.money).toHaveLength(1);
    expect(now.subs).toHaveLength(1);
    expect(now.grants).toEqual(['premium']);
  });

  test('the Black Badge on the web is recorded and marked to fulfil; nothing granted', async () => {
    const user = await member();
    const ref = paid(user, 'black_badge', 100, { card: null, paymentType: 'bank_transfer' });
    expect(await run([await stored(ref, 'webhook')])).toMatchObject({ processed: 1 });
    const now = await state(user);
    expect(now.money).toEqual([{ status: 'succeeded', cents: 100, pending: true, last4: null }]);
    expect(now.subs).toEqual([]);
    expect(now.cards).toEqual([]);
  });

  test('a declined payment is kept as failed and grants nothing', async () => {
    const user = await member();
    const ref = paid(user, 'premium_monthly', 250, { status: 'failed' });
    const id = await stored(ref, 'webhook');
    expect(await run([id])).toMatchObject({ processed: 1 });
    const now = await state(user);
    expect(now.money).toEqual([{ status: 'failed', cents: 250, pending: false, last4: null }]);
    expect(now.grants).toEqual([]);
  });

  test('a payment that does not match fails for an admin, and grants nothing', async () => {
    const user = await member();
    const cases: [string, string][] = [
      [paid(user, 'premium_monthly', 249), 'payment_mismatch_amount'],
      [paid(user, 'premium_monthly', 250, { currency: 'NGN' }), 'payment_mismatch_currency'],
      [
        paid(user, 'premium_monthly', 250, { customerEmail: 'someone@example.invalid' }),
        'payment_mismatch_customer',
      ],
      [paid(user, 'premium_monthly', 250, { memberId: null }), 'not_in_provider_state'],
      [paid(user, 'premium_monthly', 250, { memberId: crypto.randomUUID() }), 'unknown_member'],
    ];
    cases.push(['fw.unknown', 'not_in_provider_state']);
    for (const [ref, code] of cases) {
      const id = await stored(ref, 'verify');
      expect(await run([id])).toMatchObject({ failed: 1 });
      expect((await eventRow(id)).log.at(-1)?.error).toBe(code);
    }
    // A sandbox payment never counts in production.
    const id = await stored(paid(user, 'premium_monthly', 250), 'verify');
    expect(await run([id], { deployment: 'production' })).toMatchObject({ failed: 1 });
    expect((await eventRow(id)).log.at(-1)?.error).toBe('payment_mismatch_environment');
    expect((await state(user)).money).toEqual([]);
  });

  test('without Flutterwave its events wait; the other provider is not held up', async () => {
    const user = await member();
    const id = await stored(paid(user, 'premium_monthly', 250), 'webhook');
    expect(await run([id], { client: null })).toEqual({ processed: 0, failed: 0, waiting: true });
    expect((await eventRow(id)).status).toBe('received');
  });

  test('a failed attempt, then a paid retry on the same reference: the payment replaces it, granted once', async () => {
    const user = await member();
    const ref = paid(user, 'premium_monthly', 250, { status: 'failed' });
    expect(await run([await stored(ref, 'webhook')])).toMatchObject({ processed: 1 });
    expect((await state(user)).money).toEqual([
      { status: 'failed', cents: 250, pending: false, last4: null },
    ]);
    // The hosted page keeps the reference: the retry is a new Flutterwave payment for it.
    payments.set(ref, { ...payments.get(ref)!, id: '777000111', status: 'successful' });
    expect(await run([await stored(ref, 'verify')])).toMatchObject({ processed: 1 });
    // The retry's own webhook arrives later and changes nothing.
    expect(await run([await stored(ref, 'webhook')])).toMatchObject({ processed: 1 });
    const now = await state(user);
    expect(now.money).toEqual([{ status: 'succeeded', cents: 250, pending: false, last4: '4081' }]);
    expect(now.subs).toEqual([{ status: 'active', plan: 'premium' }]);
    expect(now.grants).toEqual(['premium']);
  });

  const flagged = async (user: string) =>
    (
      await worker.sql<{ code: string | null; pending: boolean }[]>`
        SELECT failure_code AS code, fulfilment_pending_at IS NOT NULL AS pending
          FROM transactions WHERE user_id = ${user}::uuid AND status = 'succeeded'
         ORDER BY created_at, id`
    ).map((r) => ({ ...r }));

  test('GAP-MOD10-60: a plan paid while one is live is recorded and left for a refund; no second subscription', async () => {
    const user = await member();
    expect(await run([await stored(paid(user, 'premium_monthly', 250), 'verify')])).toMatchObject({
      processed: 1,
    });
    expect(await run([await stored(paid(user, 'premium_monthly', 250), 'verify')])).toMatchObject({
      processed: 1,
    });
    const now = await state(user);
    expect(now.subs).toEqual([{ status: 'active', plan: 'premium' }]);
    expect(now.grants).toEqual(['premium']);
    expect(await flagged(user)).toEqual([
      { code: null, pending: false },
      { code: 'subscription_exists', pending: true },
    ]);
    // The refused payment started its own recurring subscription at Flutterwave: it is stopped,
    // with the address that payment was made with.
    const [refused] = await worker.sql<{ provider: string }[]>`
      SELECT provider_transaction_id AS provider FROM transactions
       WHERE user_id = ${user}::uuid AND failure_code = 'subscription_exists'`;
    const stop = await stopEvent(`9${refused!.provider}`);
    expect(stop).not.toBeNull();
    expect(await run([stop!])).toMatchObject({ processed: 1 });
    expect(cancelled.at(-1)).toBe(`9${refused!.provider}`);
    expect(cancelledFor.at(-1)).toBe(`FWS-${user}@example.invalid`);
  });

  test('GAP-MOD10-60: two plan checkouts completing at once give one subscription; the other payment is kept', async () => {
    const user = await member();
    const a = await stored(paid(user, 'premium_monthly', 250), 'verify');
    const b = await stored(paid(user, 'premium_monthly', 250), 'verify');
    const outcomes = await Promise.all([run([a]), run([b])]);
    expect(outcomes.map((o) => [o.processed, o.failed])).toEqual([
      [1, 0],
      [1, 0],
    ]);
    const now = await state(user);
    expect(now.subs).toHaveLength(1);
    expect(now.grants).toEqual(['premium']);
    const rows = await flagged(user);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.code === 'subscription_exists' && r.pending)).toHaveLength(1);
  });

  test('P-1297: a charge on the member’s own live subscription that carries our checkout meta is parked, never stopped; nothing granted', async () => {
    const user = await member();
    const premium = await subscribed(user);
    // A recurring charge that came back with the first checkout's meta: `subscriptionOf` names the
    // member's own live subscription.
    const chargeId = String(Math.floor(Math.random() * 1e9));
    const own: FlutterwaveClient = {
      ...flutterwave,
      subscriptionOf: (id) => Promise.resolve(id === chargeId ? premium.provider : `9${id}`),
    };
    const event = await stored(paid(user, 'premium_monthly', 250, { id: chargeId }), 'webhook');
    expect(await run([event], { client: own })).toEqual({
      processed: 0,
      failed: 1,
      waiting: false,
    });
    // The member's own subscription is not stopped, and the row is untouched.
    expect(await stopEvent(premium.provider)).toBeNull();
    const [row] = await worker.sql<{ status: string; provider: string; ends: string }[]>`
      SELECT status::text AS status, provider_subscription_id AS provider,
             current_period_end::text AS ends
        FROM subscriptions WHERE user_id = ${user}::uuid`;
    expect(row).toEqual({ status: 'active', provider: premium.provider, ends: premium.ends });
    const now = await state(user);
    expect(now.subs).toEqual([{ status: 'active', plan: 'premium' }]);
    // Nothing granted: the one grant is the first payment's.
    const [grants] = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM entitlement_grants
       WHERE user_id = ${user}::uuid AND source = 'subscription'`;
    expect(grants!.n).toBe(1);
    // The payment is recorded and waits for an admin; the event is parked for good.
    expect(await flagged(user)).toEqual([
      { code: null, pending: false },
      { code: 'renewal_unmatched', pending: true },
    ]);
    const parked = await eventRow(event);
    expect(parked.status).toBe('failed');
    expect(parked.log.at(-1)).toMatchObject({ error: 'renewal_unmatched', permanent: true });
    // …and is alerted once by webhooks.retry, never retried.
    const alerts: string[] = [];
    const notifier = {
      jobFailed: (failure: { reason?: string }) => (
        alerts.push(failure.reason ?? ''),
        Promise.resolve({ notified: 1 })
      ),
    };
    expect(
      await retryFailedWebhooks({ database: worker, notifier }, { onlyEvents: [event] }),
    ).toMatchObject({ requeued: 0, refused: 1, permanent: 1 });
    expect(alerts).toEqual(['permanent_refusal']);
  });

  test('P-1297 control: a genuine second checkout that started a different subscription is still stopped; the member’s own is not', async () => {
    const user = await member();
    const premium = await subscribed(user);
    const second = await stored(paid(user, 'premium_monthly', 250), 'verify');
    expect(await run([second])).toMatchObject({ processed: 1, failed: 0 });
    const [refused] = await worker.sql<{ provider: string }[]>`
      SELECT provider_transaction_id AS provider FROM transactions
       WHERE user_id = ${user}::uuid AND failure_code = 'subscription_exists'`;
    expect(refused).toBeDefined();
    expect(`9${refused!.provider}`).not.toBe(premium.provider);
    expect(await stopEvent(`9${refused!.provider}`)).not.toBeNull();
    expect(await stopEvent(premium.provider)).toBeNull();
    expect((await state(user)).subs).toEqual([{ status: 'active', plan: 'premium' }]);
  });

  test('the customer is checked against the address the checkout was made out to', async () => {
    const user = await member();
    // The member changed their e-mail after the link was made: the payment still counts.
    const earlier = `earlier-${user}@example.invalid`;
    const ref = paid(user, 'premium_monthly', 250, { customerEmail: earlier, metaEmail: earlier });
    expect(await run([await stored(ref, 'verify')])).toMatchObject({ processed: 1 });
    expect((await state(user)).grants).toEqual(['premium']);
    // A payer other than the one the checkout named does not.
    const other = await member();
    const id = await stored(
      paid(other, 'premium_monthly', 250, {
        customerEmail: 'someone@example.invalid',
        metaEmail: earlier,
      }),
      'verify',
    );
    expect(await run([id])).toMatchObject({ failed: 1 });
    expect((await eventRow(id)).log.at(-1)?.error).toBe('payment_mismatch_customer');
  });

  test('a returning member pays with another card: it becomes the one saved card', async () => {
    const user = await member();
    expect(await run([await stored(paid(user, 'premium_monthly', 250), 'verify')])).toMatchObject({
      processed: 1,
    });
    await owner`UPDATE subscriptions SET status = 'lapsed', lapsed_at = now()
                 WHERE user_id = ${user}::uuid`;
    const again = paid(user, 'premium_monthly', 250, {
      card: { token: `flw-t1-again-${user}`, last4: '1111', brand: 'MASTERCARD', expiry: '01/30' },
    });
    expect(await run([await stored(again, 'verify')])).toMatchObject({ processed: 1 });
    const cards = await worker.sql<{ last4: string; is_default: boolean }[]>`
      SELECT card_last4 AS last4, is_default FROM payment_methods
       WHERE user_id = ${user}::uuid ORDER BY created_at, id`;
    expect(cards.map((c) => ({ ...c }))).toEqual([
      { last4: '4081', is_default: false },
      { last4: '1111', is_default: true },
    ]);
  });

  // ------------------------------------------------------------------------------------------
  // MOD-10-API-04b (P-0516; rules 4, 7, 9; TRX-307)
  // ------------------------------------------------------------------------------------------
  const subscribed = async (user: string, product = 'premium_monthly', cents = 250) => {
    expect(await run([await stored(paid(user, product, cents), 'verify')])).toMatchObject({
      processed: 1,
    });
    const [sub] = await worker.sql<{ id: string; provider: string; ends: string }[]>`
      SELECT id::text AS id, provider_subscription_id AS provider,
             current_period_end::text AS ends
        FROM subscriptions WHERE user_id = ${user}::uuid`;
    return sub!;
  };
  test('P-0513: subscribing converts a web trial that is still running (cancelled or not); one that ended is not converted', async () => {
    const trialOf = async (user: string, endsInDays: number, cancelled: boolean) => {
      await owner`
        INSERT INTO trials (user_id, identity_key_hash, plan_code, provider, started_at, ends_at,
                            cancelled_at)
        VALUES (${user}, ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))}, 'premium',
                'flutterwave', now() + make_interval(days => ${endsInDays - 3}),
                now() + make_interval(days => ${endsInDays}),
                ${cancelled ? new Date() : null}::timestamptz)`;
    };
    const live = await member();
    const cancelled = await member();
    const ended = await member();
    await trialOf(live, 2, false);
    await trialOf(cancelled, 1, true);
    await trialOf(ended, -30, true);
    const converted = async (user: string) => {
      const sub = await subscribed(user);
      const [t] = await owner<{ converted: boolean; same: boolean }[]>`
        SELECT converted_at IS NOT NULL AS converted,
               subscription_id IS NOT DISTINCT FROM ${sub.id}::uuid AS same
          FROM trials WHERE user_id = ${user}`;
      return t!.converted && t!.same ? 'converted' : t!.converted ? 'other' : 'not';
    };
    expect([await converted(live), await converted(cancelled), await converted(ended)]).toEqual([
      'converted',
      'converted',
      'not',
    ]);
    // P-0943 (TRX-718, GAP-MOD10-118): the converting payment is a trial conversion, as
    // RevenueCat records one; a plan paid after the trial ended is a purchase.
    const kindOf = async (user: string) =>
      (
        await owner<{ kind: string }[]>`
          SELECT kind::text AS kind FROM transactions WHERE user_id = ${user} AND status = 'succeeded'`
      ).map((row) => row.kind);
    expect([await kindOf(live), await kindOf(cancelled), await kindOf(ended)]).toEqual([
      ['trial_conversion'],
      ['trial_conversion'],
      ['purchase'],
    ]);
  });

  /** A cancel or downgrade as the API hands it off (web-checkout-store handOffChange). */
  const handedOff = async (
    kind: 'cancel' | 'downgrade',
    subscriptionId: string,
    user: string,
    extra: Record<string, unknown>,
    suffix = '',
  ) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`${kind}:${subscriptionId}${suffix}`}, ${`subscription.${kind}`}, true,
              ${JSON.stringify({ source: kind, data: { subscription_id: subscriptionId, member_id: user, ...extra } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(row!.id);
    return row!.id;
  };
  const stopEvent = async (providerId: string) => {
    const [row] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events
       WHERE provider = 'flutterwave' AND event_id = ${`stop:${providerId}`}`;
    if (row) events.push(row.id);
    return row?.id ?? null;
  };
  const subRow = async (user: string) =>
    (
      await worker.sql<
        {
          status: string;
          plan: string;
          ending: boolean;
          scheduled: string | null;
          at_end: boolean;
          reasons: string[];
          grace: boolean;
        }[]
      >`
        SELECT status::text AS status, plan_code::text AS plan, cancel_at_period_end AS ending,
               scheduled_plan_code::text AS scheduled,
               scheduled_change_at IS NOT DISTINCT FROM current_period_end AS at_end,
               cancel_reasons AS reasons, grace_ends_at IS NOT NULL AS grace
          FROM subscriptions WHERE user_id = ${user}::uuid`
    ).map((r) => ({ ...r }));
  const ledger = async (user: string) =>
    (
      await worker.sql<{ kind: string; cents: number; credit: number; code: string | null }[]>`
        SELECT kind::text AS kind, amount_usd_cents::int AS cents,
               proration_credit_usd_cents::int AS credit, failure_code AS code
          FROM transactions WHERE user_id = ${user}::uuid AND status = 'succeeded'
         ORDER BY created_at, id`
    ).map((r) => ({ ...r }));

  test('an upgrade: the prorated payment moves the plan, Gold granted before Premium is revoked, the old subscription stopped once', async () => {
    const user = await member();
    const premium = await subscribed(user);
    const ref = paid(user, 'gold_monthly', 808, {
      change: { kind: 'upgrade', fromSubscription: premium.id, amountDueUsdCents: 808 },
      // Ten days into the period: a change is always paid after the plan began.
      createdAt: at('2026-12-24T10:00:00.000Z'),
    });
    expect(await run([await stored(ref, 'verify')])).toMatchObject({ processed: 1 });
    expect(await subRow(user)).toEqual([
      {
        status: 'active',
        plan: 'gold',
        ending: false,
        scheduled: null,
        at_end: false,
        reasons: [],
        grace: false,
      },
    ]);
    expect((await state(user)).grants).toEqual(['gold']);
    expect(await ledger(user)).toEqual([
      { kind: 'purchase', cents: 250, credit: 0, code: null },
      { kind: 'upgrade', cents: 808, credit: 167, code: null },
    ]);
    // The old Premium subscription is stopped by its own event, once.
    const stop = await stopEvent(premium.provider);
    expect(stop).not.toBeNull();
    expect(cancelled).not.toContain(premium.provider);
    expect(await run([stop!])).toMatchObject({ processed: 1 });
    expect(cancelled.filter((id) => id === premium.provider)).toHaveLength(1);
    // A retried copy of the payment never charges or grants twice.
    expect(await run([await stored(ref, 'webhook')])).toMatchObject({ processed: 1 });
    expect(await ledger(user)).toHaveLength(2);
    expect((await state(user)).grants).toEqual(['gold']);
  });

  test('an upgrade paid at another amount than the one asked for fails; one whose plan changed meanwhile is kept for a refund', async () => {
    const user = await member();
    const premium = await subscribed(user);
    const change = {
      kind: 'upgrade' as const,
      fromSubscription: premium.id,
      amountDueUsdCents: 808,
    };
    const wrong = await stored(paid(user, 'gold_monthly', 975, { change }), 'verify');
    expect(await run([wrong])).toMatchObject({ failed: 1 });
    expect((await eventRow(wrong)).log.at(-1)?.error).toBe('payment_mismatch_amount');
    // The member cancelled before paying: the payment is recorded for an admin refund.
    expect(await run([await handedOff('cancel', premium.id, user, { reasons: [] })])).toMatchObject(
      {
        processed: 1,
      },
    );
    expect(
      await run([await stored(paid(user, 'gold_monthly', 808, { change }), 'verify')]),
    ).toMatchObject({
      processed: 1,
    });
    expect((await ledger(user)).at(-1)).toEqual({
      kind: 'upgrade',
      cents: 808,
      credit: 167,
      code: 'subscription_changed',
    });
    // The Gold subscription that payment started is stopped too.
    const [late] = await worker.sql<{ provider: string }[]>`
      SELECT provider_transaction_id AS provider FROM transactions
       WHERE user_id = ${user}::uuid AND failure_code = 'subscription_changed'`;
    expect(await stopEvent(`9${late!.provider}`)).not.toBeNull();
    expect((await subRow(user))[0]?.plan).toBe('premium');
    expect((await state(user)).grants).toEqual(['premium']);
  });

  test('cancel: stopped at Flutterwave, then recorded with the reasons; access kept; asking again stops nothing more', async () => {
    const user = await member();
    const premium = await subscribed(user);
    const id = await handedOff('cancel', premium.id, user, { reasons: ['cost', 'bogus', 'met'] });
    expect(await run([id])).toMatchObject({ processed: 1 });
    expect(cancelled.filter((c) => c === premium.provider)).toHaveLength(1);
    expect(await subRow(user)).toEqual([
      {
        status: 'cancelled',
        plan: 'premium',
        ending: true,
        scheduled: null,
        at_end: false,
        reasons: ['cost', 'met'],
        grace: false,
      },
    ]);
    expect((await state(user)).grants).toEqual(['premium']);
    expect(
      await run([await handedOff('cancel', premium.id, user, { reasons: [] }, ':again')]),
    ).toMatchObject({
      processed: 1,
    });
    expect(cancelled.filter((c) => c === premium.provider)).toHaveLength(1);
  });

  test('cancel: when Flutterwave fails nothing is recorded and the event fails for a retry; an unknown subscription fails', async () => {
    const user = await member();
    const premium = await subscribed(user);
    cancelFails = true;
    try {
      const id = await handedOff('cancel', premium.id, user, { reasons: [] });
      expect(await run([id])).toMatchObject({ failed: 1 });
      expect((await subRow(user))[0]?.status).toBe('active');
    } finally {
      cancelFails = false;
    }
    const unknown = await handedOff('cancel', crypto.randomUUID(), user, { reasons: [] });
    expect(await run([unknown])).toMatchObject({ failed: 1 });
    expect((await eventRow(unknown)).log.at(-1)?.error).toBe('subscription_not_live');
  });

  test('a downgrade: Gold stops renewing now, Premium is scheduled for the period end, Gold kept until then', async () => {
    const user = await member();
    const gold = await subscribed(user, 'gold_monthly', 975);
    const id = await handedOff('downgrade', gold.id, user, { plan: 'premium' });
    expect(await run([id])).toMatchObject({ processed: 1 });
    expect(cancelled).toContain(gold.provider);
    expect(await subRow(user)).toEqual([
      {
        status: 'active',
        plan: 'gold',
        ending: true,
        scheduled: 'premium',
        at_end: true,
        reasons: [],
        grace: false,
      },
    ]);
    expect((await state(user)).grants).toEqual(['gold']);
    const same = await handedOff('downgrade', gold.id, user, { plan: 'gold' }, ':same');
    expect(await run([same])).toMatchObject({ failed: 1 });
  });

  /**
   * P-1285: a client whose `subscriptionOf` names `providerId` for the given payment ids: a charge
   * Flutterwave made on a subscription we already hold.
   */
  const strayClient = (providerId: string, paymentIds: string[]): FlutterwaveClient => ({
    ...flutterwave,
    subscriptionOf: (id) => Promise.resolve(paymentIds.includes(id) ? providerId : `9${id}`),
  });
  const stray = async (user: string, client: FlutterwaveClient, paymentId: string) => {
    const ref = paid(user, 'premium_monthly', 250, { id: paymentId });
    return { event: await stored(ref, 'webhook'), client };
  };
  const endPeriod = async (subscriptionId: string) => {
    await owner`
      UPDATE subscriptions SET current_period_start = now() - interval '31 days',
                               current_period_end = now() - interval '1 hour'
       WHERE id = ${subscriptionId}::uuid`;
  };
  const periodEnd = (user: string) =>
    runBillingPeriodEnd(
      { database: worker, logger, notify: () => Promise.resolve() },
      { onlyUsers: [user] },
    );

  test('P-1285: a charge on a web plan we stopped is kept for a refund (subscription_ended), stopped again, grants nothing; before and after its period end', async () => {
    const user = await member();
    const premium = await subscribed(user);
    expect(await run([await handedOff('cancel', premium.id, user, { reasons: [] })])).toMatchObject(
      { processed: 1 },
    );
    const ids = [String(Math.floor(Math.random() * 1e9)), String(Math.floor(Math.random() * 1e9))];
    const client = strayClient(premium.provider, ids);
    // Before the period end: the row is cancelled (still live).
    const before = await stray(user, client, ids[0]!);
    expect(await run([before.event], { client })).toEqual({
      processed: 1,
      failed: 0,
      waiting: false,
    });
    expect((await state(user)).subs).toEqual([{ status: 'cancelled', plan: 'premium' }]);
    expect((await flagged(user)).at(-1)).toEqual({ code: 'subscription_ended', pending: true });
    const stop = await stopEvent(premium.provider);
    expect(stop).not.toBeNull();
    expect(await run([stop!])).toMatchObject({ processed: 1 });
    expect(cancelled.filter((c) => c === premium.provider).length).toBeGreaterThanOrEqual(2);
    // After the period end the job ends the plan; another charge is refused the same way, with no
    // second subscription and no unique-index failure.
    await endPeriod(premium.id);
    expect(await periodEnd(user)).toMatchObject({ cancels: 1 });
    const after = await stray(user, client, ids[1]!);
    expect(await run([after.event], { client })).toEqual({
      processed: 1,
      failed: 0,
      waiting: false,
    });
    const now = await state(user);
    expect(now.subs).toEqual([{ status: 'lapsed', plan: 'premium' }]);
    expect(now.grants).toEqual([]);
    expect(now.plan).toBe('free');
    expect((await flagged(user)).map((f) => f.code)).toEqual([
      null,
      'subscription_ended',
      'subscription_ended',
    ]);
  });

  test('P-1285: a charge on a scheduled downgrade’s stopped plan is refused the same way; the plan keeps its schedule', async () => {
    const user = await member();
    const gold = await subscribed(user, 'gold_monthly', 975);
    expect(
      await run([await handedOff('downgrade', gold.id, user, { plan: 'premium' })]),
    ).toMatchObject({ processed: 1 });
    const id = String(Math.floor(Math.random() * 1e9));
    const charge = await stray(user, strayClient(gold.provider, [id]), id);
    expect(await run([charge.event], { client: charge.client })).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(await subRow(user)).toMatchObject([
      { status: 'active', plan: 'gold', ending: true, scheduled: 'premium' },
    ]);
    expect((await state(user)).grants).toEqual(['gold']);
    expect((await flagged(user)).at(-1)).toEqual({ code: 'subscription_ended', pending: true });
  });

  test('P-1285 race: a stray charge and the period-end job at once: the plan ends once, the payment waits for a refund, nothing granted', async () => {
    const user = await member();
    const premium = await subscribed(user);
    expect(await run([await handedOff('cancel', premium.id, user, { reasons: [] })])).toMatchObject(
      { processed: 1 },
    );
    await endPeriod(premium.id);
    const id = String(Math.floor(Math.random() * 1e9));
    const charge = await stray(user, strayClient(premium.provider, [id]), id);
    const [synced, ended] = await Promise.all([
      run([charge.event], { client: charge.client }),
      periodEnd(user),
    ]);
    expect(synced).toMatchObject({ processed: 1, failed: 0 });
    // Either the job ended it now, or found the member busy and ends it on its next run.
    if (ended.busy > 0) expect(await periodEnd(user)).toMatchObject({ cancels: 1 });
    else expect(ended).toMatchObject({ cancels: 1 });
    const now = await state(user);
    expect(now.subs).toEqual([{ status: 'lapsed', plan: 'premium' }]);
    expect(now.grants).toEqual([]);
    expect((await flagged(user)).at(-1)).toEqual({ code: 'subscription_ended', pending: true });
    const [events] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM subscription_events
       WHERE subscription_id = ${premium.id}::uuid AND event = 'lapsed'`;
    expect(events!.n).toBe(1);
  });

  test('a renewal retried in grace: the plan renews from the payment, grace cleared; outside grace it is kept for a refund', async () => {
    const user = await member();
    const premium = await subscribed(user);
    await owner`UPDATE subscriptions SET status = 'grace', grace_ends_at = now() + interval '7 days'
                 WHERE id = ${premium.id}::uuid`;
    const change = {
      kind: 'renewal' as const,
      fromSubscription: premium.id,
      amountDueUsdCents: 250,
    };
    const later = at('2027-01-14T10:00:00.000Z');
    expect(
      await run([
        await stored(paid(user, 'premium_monthly', 250, { change, createdAt: later }), 'verify'),
      ]),
    ).toMatchObject({
      processed: 1,
    });
    expect(await subRow(user)).toEqual([
      {
        status: 'active',
        plan: 'premium',
        ending: false,
        scheduled: null,
        at_end: false,
        reasons: [],
        grace: false,
      },
    ]);
    expect((await ledger(user)).map((r) => [r.kind, r.code])).toEqual([
      ['purchase', null],
      ['renewal', null],
    ]);
    // Paid again now that it is active: kept for a refund.
    expect(
      await run([
        await stored(paid(user, 'premium_monthly', 250, { change, createdAt: later }), 'verify'),
      ]),
    ).toMatchObject({
      processed: 1,
    });
    expect((await ledger(user)).at(-1)?.code).toBe('subscription_changed');
  });

  test('a change payment that no longer fits is kept for a refund: after a scheduled downgrade, or to the same plan', async () => {
    // Gold with a downgrade scheduled: still active, but set to end; an upgrade paid now no longer fits.
    const scheduled = await member();
    const gold = await subscribed(scheduled, 'gold_monthly', 975);
    expect(
      await run([await handedOff('downgrade', gold.id, scheduled, { plan: 'premium' })]),
    ).toMatchObject({ processed: 1 });
    const late = paid(scheduled, 'premium_monthly', 100, {
      change: { kind: 'upgrade', fromSubscription: gold.id, amountDueUsdCents: 100 },
      createdAt: at('2026-12-24T10:00:00.000Z'),
    });
    expect(await run([await stored(late, 'verify')])).toMatchObject({ processed: 1 });
    expect((await ledger(scheduled)).at(-1)?.code).toBe('subscription_changed');
    expect((await subRow(scheduled))[0]).toMatchObject({ plan: 'gold', scheduled: 'premium' });
    // An "upgrade" to the plan the member already has.
    const same = await member();
    const premium = await subscribed(same);
    const ref = paid(same, 'premium_monthly', 120, {
      change: { kind: 'upgrade', fromSubscription: premium.id, amountDueUsdCents: 120 },
      createdAt: at('2026-12-24T10:00:00.000Z'),
    });
    expect(await run([await stored(ref, 'verify')])).toMatchObject({ processed: 1 });
    expect((await ledger(same)).at(-1)?.code).toBe('subscription_changed');
    expect((await state(same)).grants).toEqual(['premium']);
  });

  test("a hand-off naming another member's subscription is refused, and that subscription is unchanged", async () => {
    const owner_ = await member();
    const theirs = await subscribed(owner_);
    const other = await member();
    const before = cancelled.length;
    const id = await handedOff('cancel', theirs.id, other, { reasons: ['cost'] });
    expect(await run([id])).toMatchObject({ failed: 1 });
    expect((await eventRow(id)).log.at(-1)?.error).toBe('subscription_not_live');
    expect(cancelled).toHaveLength(before);
    expect((await subRow(owner_))[0]).toMatchObject({
      status: 'active',
      ending: false,
      reasons: [],
    });
  });

  test('cancel in grace is recorded without asking Flutterwave; grace stays', async () => {
    const user = await member();
    const premium = await subscribed(user);
    await owner`UPDATE subscriptions SET status = 'grace', grace_ends_at = now() + interval '7 days'
                 WHERE id = ${premium.id}::uuid`;
    expect(
      await run([await handedOff('cancel', premium.id, user, { reasons: ['few'] })]),
    ).toMatchObject({
      processed: 1,
    });
    expect(cancelled).not.toContain(premium.provider);
    expect(await subRow(user)).toEqual([
      {
        status: 'grace',
        plan: 'premium',
        ending: true,
        scheduled: null,
        at_end: false,
        reasons: ['few'],
        grace: true,
      },
    ]);
  });

  test('P-0535: purchase evidence: the terms accepted before paying, the checkout device if it is the payer’s', async () => {
    const terms = async (at: string) => {
      const [doc] = await owner<{ id: string }[]>`
        INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md)
        VALUES ('terms', ${`8.${Math.floor(Math.random() * 1e6)}`}, 'en', 'Terms', 'Short', 'Body')
        RETURNING id::text AS id`;
      documents.push(doc!.id);
      return { id: doc!.id, at };
    };
    const consent = (user: string, doc: { id: string; at: string }, action = 'granted') =>
      owner`
        INSERT INTO consent_records (user_id, kind, action, document_id, version, screen_code, created_at)
        VALUES (${user}::uuid, 'terms', ${action}, ${doc.id}::uuid, '1.0', 'B1', ${doc.at})`;
    const device = async (user: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO devices (user_id, fingerprint_hash, platform)
        VALUES (${user}::uuid, ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))}, 'web')
        RETURNING id::text AS id`;
      return row!.id;
    };
    const evidence = async (user: string) =>
      (
        await owner<
          {
            device: string | null;
            terms: string | null;
            three_ds: string | null;
            country: string | null;
            policy: string | null;
          }[]
        >`
          SELECT device_id::text AS device, terms_document_id::text AS terms,
                 three_ds_result AS three_ds, ip_country::text AS country,
                 refund_policy_document_id::text AS policy
            FROM transactions WHERE user_id = ${user}::uuid ORDER BY created_at, id`
      ).map((r) => ({ ...r }));

    // Paid 14 Dec 10:00 (story dates, `at`): of the terms accepted on 1 and 5 Dec, the later counts;
    // those of 20 Dec do not, and a newer consent of another kind changes nothing.
    const user = await member();
    await consent(user, await terms(at('2026-12-01T00:00:00Z')));
    const before = await terms(at('2026-12-05T00:00:00Z'));
    await consent(user, before);
    await consent(user, await terms(at('2026-12-20T00:00:00Z')));
    await owner`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${user}::uuid, 'marketing', 'granted', '1.0', 'B1', ${at('2026-12-10T00:00:00Z')})`;
    const mine = await device(user);
    const ref = paid(user, 'black_badge', 100, { deviceId: mine });
    expect(await run([await stored(ref, 'webhook')])).toMatchObject({ processed: 1 });
    expect(await evidence(user)).toEqual([
      { device: mine, terms: before.id, three_ds: null, country: null, policy: null },
    ]);

    // Terms accepted, then withdrawn before the payment: none in force.
    const withdrew = await member();
    const accepted = await terms(at('2026-12-01T00:00:00Z'));
    await consent(withdrew, accepted);
    await consent(withdrew, { id: accepted.id, at: at('2026-12-03T00:00:00Z') }, 'withdrawn');
    const w = paid(withdrew, 'black_badge', 100);
    expect(await run([await stored(w, 'webhook')])).toMatchObject({ processed: 1 });
    expect((await evidence(withdrew))[0]?.terms).toBeNull();

    // Another member's device, a malformed one, none, and no terms accepted: all NULL.
    for (const deviceId of [await device(await member()), 'not-a-uuid', undefined]) {
      const other = await member();
      const r = paid(other, 'black_badge', 100, deviceId === undefined ? {} : { deviceId });
      expect(await run([await stored(r, 'webhook')])).toMatchObject({ processed: 1 });
      expect(await evidence(other)).toEqual([
        { device: null, terms: null, three_ds: null, country: null, policy: null },
      ]);
    }

    // A declined attempt keeps the evidence; a paid retry on the same reference takes the retry's:
    // its checkout device, and the terms accepted since.
    const retrier = await member();
    const doc = await terms(at('2026-12-01T00:00:00Z'));
    await consent(retrier, doc);
    const own = await device(retrier);
    const retry = paid(retrier, 'black_badge', 100, { deviceId: own, status: 'failed' });
    expect(await run([await stored(retry, 'webhook')])).toMatchObject({ processed: 1 });
    expect(await evidence(retrier)).toEqual([
      { device: own, terms: doc.id, three_ds: null, country: null, policy: null },
    ]);
    const newer = await terms(at('2026-12-10T00:00:00Z'));
    await consent(retrier, newer);
    const another = await device(retrier);
    payments.set(retry, {
      ...payments.get(retry)!,
      id: '777000222',
      status: 'successful',
      deviceId: another,
    });
    expect(await run([await stored(retry, 'verify')])).toMatchObject({ processed: 1 });
    expect(await evidence(retrier)).toEqual([
      { device: another, terms: newer.id, three_ds: null, country: null, policy: null },
    ]);
  });

  test('card expiry: MM/YY only', () => {
    expect(expiryOf('09/31')).toEqual({ month: 9, year: 2031 });
    expect(expiryOf('13/31')).toEqual({ month: null, year: null });
    expect(expiryOf(null)).toEqual({ month: null, year: null });
  });
  // P-1407 (TRX-1182): the vendor writes are made between two attempts, with no transaction open;
  // the attempt that records one re-reads the state it was decided on.
  test('P-1407: the cancel is sent with no transaction open: the subscription row is free meanwhile; recorded after it, once', async () => {
    const user = await member();
    const premium = await subscribed(user);
    const id = await handedOff('cancel', premium.id, user, { reasons: ['cost'] });
    const free: boolean[] = [];
    const watching: FlutterwaveClient = {
      ...flutterwave,
      cancelSubscription: async (sub, email, decidedOn) => {
        free.push(
          await owner
            .begin(async (tx) => {
              await tx`SELECT id FROM subscriptions WHERE id = ${premium.id}::uuid FOR UPDATE NOWAIT`;
              return true;
            })
            .catch((error: { code?: string }) => {
              if (error.code === '55P03') return false;
              throw error;
            }),
        );
        return flutterwave.cancelSubscription(sub, email, decidedOn);
      },
    };
    const outcome = await run([id], { client: watching });
    expect(outcome).toMatchObject({ processed: 1, failed: 0 });
    expect(outcome.stateChangedAfterWrite).toBeUndefined();
    expect(free).toEqual([true]);
    expect(cancelled.filter((c) => c === premium.provider)).toHaveLength(1);
    expect((await subRow(user))[0]).toMatchObject({ status: 'cancelled', ending: true });
    expect((await eventRow(id)).log).toEqual([]);
  });

  test('P-1407: a run whose event lock died sends no write: the cancel is never asked, the event waits; a run holding it applies it once', async () => {
    const user = await member();
    const premium = await subscribed(user);
    const id = await handedOff('cancel', premium.id, user, { reasons: ['cost'] });
    let asked = 0;
    const counting: FlutterwaveClient = {
      ...flutterwave,
      cancelSubscription: (sub, email, decidedOn) => {
        asked += 1;
        return flutterwave.cancelSubscription(sub, email, decidedOn);
      },
    };
    const held = eventLockForTests();
    // The lock is taken, then its session is gone before the first call.
    const lost = { ...held, held: () => Promise.resolve(false) };
    try {
      const outcome = await syncRevenueCatEvents(
        {
          database: worker,
          eventLock: lost,
          revenueCat,
          flutterwave: counting,
          deployment: 'sandbox',
          logger,
          notify: () => Promise.resolve(),
        },
        { onlyEvents: [id] },
      );
      expect(outcome).toMatchObject({ processed: 0, failed: 0 });
      expect(asked).toBe(0);
      expect((await eventRow(id)).status).toBe('received');
      expect((await subRow(user))[0]).toMatchObject({ status: 'active', ending: false });
    } finally {
      await held.close();
    }
    expect(await run([id], { client: counting })).toMatchObject({ processed: 1, failed: 0 });
    expect(asked).toBe(1);
    expect((await subRow(user))[0]).toMatchObject({ status: 'cancelled', ending: true });
  });

  /**
   * A cancel hand-off whose subscription changes (another request, committed) while Flutterwave
   * answers the first cancel. Returns the run's outcome and the event.
   */
  const cancelCrossed = async (notifier?: FailureNotifier) => {
    const user = await member();
    const premium = await subscribed(user);
    const id = await handedOff('cancel', premium.id, user, { reasons: ['cost'] });
    let asked = 0;
    const crossing: FlutterwaveClient = {
      ...flutterwave,
      cancelSubscription: async (sub, email, decidedOn) => {
        asked += 1;
        if (asked === 1) {
          await owner`
            UPDATE subscriptions SET latest_event_at = now() + interval '1 second'
             WHERE id = ${premium.id}::uuid`;
        }
        return flutterwave.cancelSubscription(sub, email, decidedOn);
      },
    };
    const outcome = await syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat,
        flutterwave: crossing,
        deployment: 'sandbox',
        logger,
        notify: () => Promise.resolve(),
        ...(notifier ? { notifier } : {}),
      },
      { onlyEvents: [id] },
    );
    return { outcome, id, user, provider: premium.provider, asked };
  };

  test('P-1407: a change after the cancel is seen: the cancel is decided again on the new state, the event applied, the change noted and counted', async () => {
    const crossed = await cancelCrossed();
    expect(crossed.outcome).toMatchObject({ processed: 1, failed: 0, stateChangedAfterWrite: 1 });
    // Idempotent at Flutterwave: asked again for the new state, and recorded once.
    expect(crossed.asked).toBe(2);
    expect((await subRow(crossed.user))[0]).toMatchObject({ status: 'cancelled', ending: true });
    const row = await eventRow(crossed.id);
    expect(row.status).toBe('processed');
    expect(row.log).toEqual([
      expect.objectContaining({
        warning: 'state_changed_after_write',
        writes: ['fw.cancelSubscription'],
      }),
    ]);
    expect(logger.lines).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'billing.sync applied an event on a state that changed after its vendor write',
        fields: { event: crossed.id, writes: ['fw.cancelSubscription'] },
      }),
    );
  });

  test(`P-1407: more than ${STATE_CONFLICTS_ALERT_PER_DAY} such events in 24 hours raise one job.failed named for the day; older ones do not count`, async () => {
    const raised: JobFailure[] = [];
    const notifier: FailureNotifier = {
      jobFailed: (failure) => {
        raised.push(failure);
        return Promise.resolve({ notified: 1 });
      },
    };
    const counted = async () =>
      (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n
            FROM webhook_events w, LATERAL jsonb_array_elements(w.attempt_log) e
           WHERE e ->> 'warning' = 'state_changed_after_write'
             AND (e ->> 'at')::timestamptz > now() - interval '24 hours'`
      )[0]!.n;
    /** Earlier runs' notes, on events of this test, at `ago` hours back. */
    const noted = async (times: number, ago: number) => {
      for (let i = 0; i < times; i += 1) {
        const [row] = await owner<{ id: string }[]>`
          INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload,
                                      status, attempt_log)
          VALUES ('flutterwave', ${`p1407-note:${crypto.randomUUID()}`}, 'subscription.cancel', true,
                  '{}'::jsonb, 'processed',
                  jsonb_build_array(jsonb_build_object(
                    'at', now() - make_interval(hours => ${ago}),
                    'warning', 'state_changed_after_write')))
          RETURNING id::text AS id`;
        events.push(row!.id);
      }
    };
    // A note older than 24 hours is not counted.
    await noted(1, 25);
    const before = await counted();
    if (before < STATE_CONFLICTS_ALERT_PER_DAY) {
      await noted(STATE_CONFLICTS_ALERT_PER_DAY - 1 - before, 1);
      // Up to the threshold itself: no alert.
      await cancelCrossed(notifier);
      expect(await counted()).toBe(STATE_CONFLICTS_ALERT_PER_DAY);
      expect(raised).toEqual([]);
    }
    // One more: the alert, named for today (UTC); the notifier keeps one per name.
    await cancelCrossed(notifier);
    const [today] = await owner<{ day: string }[]>`
      SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`;
    expect(raised).toEqual([
      { job: 'billing.sync', jobId: `state-conflict:${today!.day}`, reason: 'item_stuck' },
    ]);
  });
});

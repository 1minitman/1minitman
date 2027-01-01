import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  FlutterwaveQueryError,
  RevenueCatQueryError,
  type FlutterwaveClient,
  type FlutterwaveRefunds,
  type RefundState,
  type RevenueCatRefunds,
  type VerifiedPayment,
} from '@1minitman/billing';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { postgresFailureNotifier, type FailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createWorkerSystemRefunds } from './refund-request';
import { syncRevenueCatEvents } from './revenuecat-sync';
import { eventLockForTests } from './event-lock-test-support';

const eventLock = eventLockForTests();

// MOD-10-API-08a (P-0519; rules 4, 13–15; TRX-308) on PostgreSQL: `billing.sync` applies a refund
// request once. A web payment is verified with Flutterwave again before money moves back; the
// refund is asked of Flutterwave (or, for Google Play, of RevenueCat), and once it is done the
// ledger and the member's access follow. Flutterwave pays back over days: a refund it has not
// finished is asked about again later. The fakes answer as the documented calls do.

describe.skipIf(!databaseTestsReady || !migrationUrl)('billing.sync for refunds', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const events: string[] = [];
  const payments = new Map<string, VerifiedPayment>();
  const asked: { id: string; cents: number }[] = [];
  /** How the fake answers a refund: a state, a refusal, a lost answer, or a yes with no id. */
  let answer: RefundState | 'refuse' | 'lost' | 'noid' = 'succeeded';
  let later: RefundState | null = 'succeeded';
  /** Whether a lookup finds the refund it made, finds none, or fails. */
  let lookup: 'found' | 'none' | 'fail' | 'refuse' = 'found';
  let lookups = 0;
  /** The refunds the fake Flutterwave made, by our reference. */
  const made = new Map<string, { refundId: string; state: RefundState }>();
  const googleRefunds: [string, string][] = [];
  let google: 'ok' | 'lost' | 'refuse' = 'ok';
  const flutterwave: FlutterwaveClient = {
    environment: 'sandbox',
    createPaymentLink: () => Promise.reject(new Error('not used')),
    verifyByReference: (ref) => Promise.resolve(payments.get(ref) ?? null),
    subscriptionOf: (id) => Promise.resolve(`9${id}`),
    // P-1292: recurring charges are verified by id; nothing is listed unless a test says so.
    verifyById: (id) =>
      Promise.resolve([...payments.values()].find((payment) => payment.id === id) ?? null),
    subscriptionIdsOf: () => Promise.resolve([]),
    chargeIdsOf: () => Promise.resolve([]),
    cancelSubscription: () => Promise.resolve(),
  };
  const flutterwaveRefunds: FlutterwaveRefunds = {
    refund: ({ flutterwaveTransactionId, amountUsdCents, comment }) => {
      if (answer === 'refuse') return Promise.reject(new FlutterwaveQueryError(400));
      asked.push({ id: flutterwaveTransactionId, cents: amountUsdCents });
      const refund = {
        refundId: `77${asked.length}`,
        state: (['lost', 'noid'].includes(answer) ? 'succeeded' : answer) as RefundState,
      };
      made.set(comment, refund);
      // The refund exists at Flutterwave either way; only its answer is lost or unreadable.
      if (answer === 'lost') return Promise.reject(new FlutterwaveQueryError(0));
      if (answer === 'noid') return Promise.reject(new FlutterwaveQueryError(200));
      return Promise.resolve(refund);
    },
    refundState: () => Promise.resolve(later),
    findRefund: ({ reference }) => {
      lookups += 1;
      if (lookup === 'fail') return Promise.reject(new FlutterwaveQueryError(503));
      if (lookup === 'refuse') return Promise.reject(new FlutterwaveQueryError(400));
      return Promise.resolve(lookup === 'found' ? (made.get(reference) ?? null) : null);
    },
  };
  const revenueCatRefunds: RevenueCatRefunds = {
    refundGooglePurchase: (user, tx) => {
      if (google === 'refuse') return Promise.reject(new RevenueCatQueryError(400));
      googleRefunds.push([user, tx]);
      if (google === 'lost') return Promise.reject(new RevenueCatQueryError(0));
      return Promise.resolve();
    },
  };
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
      await owner`DELETE FROM webhook_events WHERE payload->'data'->>'refund_id' IN
                    (SELECT r.id::text FROM refunds r JOIN transactions t ON t.id = r.transaction_id
                      WHERE t.user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM refunds WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM payment_methods WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                    (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    if (events.length > 0)
      await owner`DELETE FROM webhook_events WHERE id = ANY(${events}::uuid[])`;
    await owner.end();
    await worker.close();
  });

  const run = (ids: string[], notifier?: FailureNotifier) =>
    syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat: { subscriber: () => Promise.resolve(null) },
        flutterwave,
        deployment: 'sandbox',
        refunds: { flutterwaveRefunds, revenueCatRefunds },
        logger,
        notify: () => Promise.resolve(),
        ...(notifier ? { notifier } : {}),
      },
      { onlyEvents: ids },
    );

  /** A member on Premium, paid on the web: the plan, its grant and its money row. */
  const subscribed = async () => {
    const user = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`rfs-${user}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(user);
    await setMemberRoleForTest(user, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    const txRef = `fw.${crypto.randomUUID()}`;
    payments.set(txRef, {
      id: String(Math.floor(Math.random() * 1e9)),
      txRef,
      status: 'successful',
      amountUsdCents: 250,
      currency: 'USD',
      customerEmail: `rfs-${user}@example.invalid`,
      paymentType: 'card',
      card: { token: `flw-t1-${txRef}`, last4: '4081', brand: 'VISA', expiry: '09/31' },
      memberId: user,
      priceId: prices.premium_monthly!,
      createdAt: '2026-12-14T10:00:00.000Z',
    });
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`verify:${txRef}`}, 'charge.completed', true,
              ${JSON.stringify({ data: { tx_ref: txRef } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(row!.id);
    expect(await run([row!.id])).toMatchObject({ processed: 1 });
    const [paid] = await worker.sql<{ id: string; flw: string }[]>`
      SELECT id::text AS id, provider_transaction_id AS flw FROM transactions WHERE user_id = ${user}::uuid`;
    return { user, transactionId: paid!.id, flw: paid!.flw, txRef };
  };
  /** A refund request and its hand-off, as the API's executor or port writes them. */
  const requested = async (
    transactionId: string,
    cents: number,
    accessAction = 'revoke_now',
    provider = 'flutterwave',
  ) => {
    const [refund] = await owner<{ id: string }[]>`
      INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by,
                           idempotency_key, access_action)
      VALUES (${transactionId}::uuid, ${cents}, 'service_issue', 'pending', 'system',
              ${`test:${crypto.randomUUID()}`}, ${accessAction})
      RETURNING id::text AS id`;
    const [event] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES (${provider}, ${`refund:${refund!.id}`}, 'refund.request', true,
              ${JSON.stringify({ source: 'refund', data: { refund_id: refund!.id } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(event!.id);
    return { refundId: refund!.id, eventId: event!.id };
  };
  const refund = async (id: string) =>
    (
      await worker.sql<
        {
          status: string;
          provider_refund_id: string | null;
          failure: string | null;
          done: boolean;
        }[]
      >`
        SELECT status, provider_refund_id, failure_message AS failure, completed_at IS NOT NULL AS done
          FROM refunds WHERE id = ${id}::uuid`
    ).map((r) => ({ ...r }))[0];
  const ledger = async (user: string) => {
    const [t] = await worker.sql<{ status: string; pending: boolean }[]>`
      SELECT status::text AS status, fulfilment_pending_at IS NOT NULL AS pending FROM transactions
       WHERE user_id = ${user}::uuid`;
    const [s] = await worker.sql<{ status: string; ending: boolean; provider: string }[]>`
      SELECT status::text AS status, cancel_at_period_end AS ending, provider_subscription_id AS provider
        FROM subscriptions WHERE user_id = ${user}::uuid`;
    const grants = await worker.sql<{ plan: string }[]>`
      SELECT plan_code::text AS plan FROM entitlement_grants
       WHERE user_id = ${user}::uuid AND source = 'subscription' AND revoked_at IS NULL`;
    return {
      tx: t!.status,
      pending: t!.pending,
      sub: s!.status,
      ending: s!.ending,
      provider: s!.provider,
      grants: grants.map((g) => g.plan),
    };
  };

  test('a web refund done at once: re-verified, asked once, the plan revoked and stopped; asking again does nothing', async () => {
    answer = 'succeeded';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 250);
    expect(await run([eventId])).toMatchObject({ processed: 1, failed: 0 });
    expect(asked.at(-1)).toEqual({ id: paid.flw, cents: 250 });
    expect(await refund(refundId)).toMatchObject({ status: 'succeeded', done: true });
    const now = await ledger(paid.user);
    expect(now).toMatchObject({ tx: 'refunded', sub: 'refunded', ending: true, grants: [] });
    const [stop] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events WHERE event_id = ${`stop:${now.provider}`}`;
    expect(stop).toBeDefined();
    events.push(stop!.id);
    const count = asked.length;
    // The same request handed off again is not refunded twice.
    const [again] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`refund:${refundId}:again`}, 'refund.request', true,
              ${JSON.stringify({ source: 'refund', data: { refund_id: refundId } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(again!.id);
    expect(await run([again!.id])).toMatchObject({ processed: 1 });
    expect(asked).toHaveLength(count);
  });

  test('a partial refund keeping access to the period end', async () => {
    answer = 'succeeded';
    const paid = await subscribed();
    const { eventId } = await requested(paid.transactionId, 100, 'keep_until_period_end');
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    expect(await ledger(paid.user)).toMatchObject({
      tx: 'partially_refunded',
      sub: 'active',
      ending: true,
      grants: ['premium'],
    });
  });

  test('Flutterwave still paying back: processing, asked again later (not before), then settled', async () => {
    answer = 'pending';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 250);
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    expect(await refund(refundId)).toMatchObject({ status: 'processing', done: false });
    const [check] = await worker.sql<{ id: string; deferred: boolean }[]>`
      SELECT id::text AS id, received_at > now() AS deferred FROM webhook_events
       WHERE event_id = ${`refund-check:${refundId}:1`}`;
    events.push(check!.id);
    expect(check!.deferred).toBe(true);
    // Not before its time.
    expect(await run([check!.id])).toEqual({ processed: 0, failed: 0, waiting: false });
    await owner`UPDATE webhook_events SET received_at = now() - interval '1 second' WHERE id = ${check!.id}::uuid`;
    later = 'pending';
    expect(await run([check!.id])).toMatchObject({ processed: 1 });
    const [next] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events WHERE event_id = ${`refund-check:${refundId}:2`}`;
    events.push(next!.id);
    await owner`UPDATE webhook_events SET received_at = now() - interval '1 second' WHERE id = ${next!.id}::uuid`;
    later = 'succeeded';
    expect(await run([next!.id])).toMatchObject({ processed: 1 });
    expect(await refund(refundId)).toMatchObject({ status: 'succeeded', done: true });
    expect((await ledger(paid.user)).tx).toBe('refunded');
  });

  test('a refund Flutterwave refuses, or a payment it no longer shows, fails and frees its amount', async () => {
    const paid = await subscribed();
    answer = 'refuse';
    const refused = await requested(paid.transactionId, 100);
    expect(await run([refused.eventId])).toMatchObject({ processed: 1 });
    expect(await refund(refused.refundId)).toMatchObject({
      status: 'failed',
      failure: 'provider_refused_400',
    });
    answer = 'succeeded';
    payments.set(paid.txRef, { ...payments.get(paid.txRef)!, status: 'failed' });
    const gone = await requested(paid.transactionId, 250);
    expect(await run([gone.eventId])).toMatchObject({ processed: 1 });
    expect(await refund(gone.refundId)).toMatchObject({
      status: 'failed',
      failure: 'not_in_provider_state',
    });
    // Failed refunds hold nothing: the whole amount can still be asked for (rule 15).
    expect((await requested(paid.transactionId, 250)).refundId).toBeString();
    expect((await ledger(paid.user)).grants).toEqual(['premium']);
  });

  test('Google Play is refunded through RevenueCat, which revokes in the store', async () => {
    const user = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`rfg-${user}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(user);
    const [price] = await owner<{ id: string; product: number }[]>`
      SELECT pr.id::text AS id, p.id::int AS product FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'black_badge' AND pr.provider = 'google_play' AND pr.valid_to IS NULL`;
    const store = `GPA.${crypto.randomUUID().slice(0, 12)}`;
    const [tx] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method, environment)
      VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'google_play', ${store},
              ${`revenuecat:${store}`}, 'purchase', 'succeeded', 100, 'store', 'sandbox')
      RETURNING id::text AS id`;
    const { refundId, eventId } = await requested(tx!.id, 100, 'not_applicable', 'revenuecat');
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    expect(googleRefunds.at(-1)).toEqual([user, store]);
    expect(await refund(refundId)).toMatchObject({
      status: 'succeeded',
      provider_refund_id: `revenuecat:${store}`,
    });
  });

  test('the worker system refund port: a request with its hand-off, once per key; refused as the API refuses', async () => {
    const port = createWorkerSystemRefunds(worker);
    const paid = await subscribed();
    const key = `wsr-${crypto.randomUUID()}`;
    const first = await port.request({
      transactionId: paid.transactionId,
      amountUsdCents: 250,
      reason: 'service_issue',
      idempotencyKey: key,
    });
    expect(first).toMatchObject({ ok: true, guided: false });
    expect(
      await port.request({
        transactionId: paid.transactionId,
        amountUsdCents: 250,
        reason: 'service_issue',
        idempotencyKey: key,
      }),
    ).toEqual(first);
    const refundId = (first as { refundId: string }).refundId;
    const [row] = await worker.sql<{ status: string; access: string; handed: boolean }[]>`
      SELECT status, access_action AS access,
             EXISTS (SELECT 1 FROM webhook_events w WHERE w.event_id = ${`refund:${refundId}`}) AS handed
        FROM refunds WHERE id = ${refundId}::uuid`;
    expect({ ...row }).toEqual({ status: 'pending', access: 'revoke_now', handed: true });
    // Nothing remains (rule 15); an unknown or malformed transaction; and the App Store (rule 13).
    expect(
      await port.request({
        transactionId: paid.transactionId,
        amountUsdCents: 1,
        reason: 'duplicate',
        idempotencyKey: `${key}-more`,
      }),
    ).toEqual({ ok: false, code: 'validation' });
    for (const transactionId of [crypto.randomUUID(), 'not-a-uuid']) {
      expect(
        await port.request({
          transactionId,
          amountUsdCents: 1,
          reason: 'duplicate',
          idempotencyKey: `${key}-${transactionId}`,
        }),
      ).toEqual({ ok: false, code: 'not_found' });
    }
    const user = paid.user;
    const [price] = await owner<{ id: string; product: number }[]>`
      SELECT pr.id::text AS id, p.id::int AS product FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'black_badge' AND pr.provider = 'app_store' AND pr.valid_to IS NULL`;
    const store = `ios-${crypto.randomUUID().slice(0, 12)}`;
    const [apple] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method, environment)
      VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'app_store', ${store},
              ${`revenuecat:${store}`}, 'purchase', 'succeeded', 100, 'store', 'sandbox')
      RETURNING id::text AS id`;
    // An App Store badge: recorded as guided (the member asks Apple), with no hand-off.
    const guided = await port.request({
      transactionId: apple!.id,
      amountUsdCents: 100,
      reason: 'badge_not_approved',
      idempotencyKey: `${key}-apple`,
    });
    expect(guided).toMatchObject({ ok: true, guided: true });
    const [kept] = await worker.sql<
      { status: string; guided: boolean; access: string; handed: boolean }[]
    >`
      SELECT status, store_guided AS guided, access_action AS access,
             EXISTS (SELECT 1 FROM webhook_events w
                      WHERE w.event_id = 'refund:' || r.id::text) AS handed
        FROM refunds r WHERE id = ${(guided as { refundId: string }).refundId}::uuid`;
    expect({ ...kept }).toEqual({
      status: 'pending',
      guided: true,
      access: 'not_applicable',
      handed: false,
    });
  });

  // --------------------------------------------------------------------------------------------
  // Never asked twice (reviewer and coordinator, 14 Dec 2026)
  // --------------------------------------------------------------------------------------------
  const again = async (eventId: string) => {
    await owner`UPDATE webhook_events SET status = 'received' WHERE id = ${eventId}::uuid`;
    return run([eventId]);
  };
  const marked = async (id: string) =>
    (
      await worker.sql<{ status: string; submitted: boolean; attention: string | null }[]>`
        SELECT status, submitted_at IS NOT NULL AS submitted, attention FROM refunds
         WHERE id = ${id}::uuid`
    ).map((r) => ({ ...r }))[0];

  test('a lost answer after a refund Flutterwave made: one refund only, found by our reference on the retry', async () => {
    answer = 'lost';
    lookup = 'found';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 250);
    const before = asked.length;
    expect(await run([eventId])).toMatchObject({ processed: 0, failed: 1 });
    // The marker was committed before the call: the rolled-back run kept it.
    expect(await marked(refundId)).toEqual({ status: 'pending', submitted: true, attention: null });
    expect(await again(eventId)).toMatchObject({ processed: 1 });
    expect(asked.length - before).toBe(1);
    expect(await refund(refundId)).toMatchObject({ status: 'succeeded', done: true });
    expect((await ledger(paid.user)).tx).toBe('refunded');
    answer = 'succeeded';
  });

  test('a lost answer the lookup cannot place: left to an admin, never asked again', async () => {
    answer = 'lost';
    lookup = 'none';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 100);
    const before = asked.length;
    expect(await run([eventId])).toMatchObject({ failed: 1 });
    // The lookup fails first: tried again later, still nothing sent.
    lookup = 'fail';
    expect(await again(eventId)).toMatchObject({ failed: 1 });
    lookup = 'none';
    expect(await again(eventId)).toMatchObject({ processed: 1 });
    expect(await marked(refundId)).toEqual({
      status: 'pending',
      submitted: true,
      attention: 'provider_answer_lost',
    });
    // Asked again: nothing more is sent, nor looked up, while it waits for an admin.
    const looked = lookups;
    expect(await again(eventId)).toMatchObject({ processed: 1 });
    expect(asked.length - before).toBe(1);
    expect(lookups).toBe(looked);
    answer = 'succeeded';
    lookup = 'found';
  });

  test('a yes without a readable refund is never retried; it waits for an admin', async () => {
    answer = 'noid';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 250);
    const before = asked.length;
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    expect(await marked(refundId)).toEqual({
      status: 'pending',
      submitted: true,
      attention: 'provider_answer_unreadable',
    });
    expect(await again(eventId)).toMatchObject({ processed: 1 });
    expect(asked.length - before).toBe(1);
    answer = 'succeeded';
  });

  test('Google Play: a lost answer is left to an admin with no second call; a refusal fails', async () => {
    const google_ = async () => {
      const user = crypto.randomUUID();
      await worker.sql`
        INSERT INTO users (id, email, first_name, status, onboarding_step)
        VALUES (${user}, ${`rfg2-${user}@example.invalid`}, 'Test', 'active', 10)`;
      members.push(user);
      const [price] = await owner<{ id: string; product: number }[]>`
        SELECT pr.id::text AS id, p.id::int AS product FROM prices pr JOIN products p ON p.id = pr.product_id
         WHERE p.code = 'black_badge' AND pr.provider = 'google_play' AND pr.valid_to IS NULL`;
      const store = `GPA.${crypto.randomUUID().slice(0, 12)}`;
      const [tx] = await owner<{ id: string }[]>`
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents, payment_method, environment)
        VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'google_play', ${store},
                ${`revenuecat:${store}`}, 'purchase', 'succeeded', 100, 'store', 'sandbox')
        RETURNING id::text AS id`;
      return requested(tx!.id, 100, 'not_applicable', 'revenuecat');
    };
    google = 'lost';
    const lost = await google_();
    const before = googleRefunds.length;
    expect(await run([lost.eventId])).toMatchObject({ failed: 1 });
    expect(await again(lost.eventId)).toMatchObject({ processed: 1 });
    expect(await marked(lost.refundId)).toEqual({
      status: 'pending',
      submitted: true,
      attention: 'provider_answer_lost',
    });
    expect(googleRefunds.length - before).toBe(1);
    google = 'refuse';
    const refused = await google_();
    expect(await run([refused.eventId])).toMatchObject({ processed: 1 });
    expect(await refund(refused.refundId)).toMatchObject({
      status: 'failed',
      failure: 'provider_refused_400',
    });
    google = 'ok';
  });

  test('a refund Flutterwave no longer shows is left to an admin, never failed', async () => {
    answer = 'pending';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 250);
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    const [check] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events WHERE event_id = ${`refund-check:${refundId}:1`}`;
    events.push(check!.id);
    await owner`UPDATE webhook_events SET received_at = now() - interval '1 second' WHERE id = ${check!.id}::uuid`;
    later = null;
    expect(await run([check!.id])).toMatchObject({ processed: 1 });
    expect(await marked(refundId)).toEqual({
      status: 'processing',
      submitted: true,
      attention: 'provider_has_no_refund',
    });
    later = 'succeeded';
    answer = 'succeeded';
  });

  test('a lookup Flutterwave refuses (4xx) is left to an admin: processed, nothing sent', async () => {
    answer = 'lost';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 100);
    const before = asked.length;
    expect(await run([eventId])).toMatchObject({ failed: 1 });
    lookup = 'refuse';
    expect(await again(eventId)).toMatchObject({ processed: 1, failed: 0 });
    expect(await marked(refundId)).toEqual({
      status: 'pending',
      submitted: true,
      attention: 'provider_lookup_refused',
    });
    expect(asked.length - before).toBe(1);
    lookup = 'found';
    answer = 'succeeded';
  });

  test('still pending after 45 days: left to an admin, still processing, its amount still held', async () => {
    answer = 'pending';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 250);
    expect(await run([eventId])).toMatchObject({ processed: 1 });
    await owner`UPDATE refunds SET created_at = now() - interval '46 days' WHERE id = ${refundId}::uuid`;
    const [check] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events WHERE event_id = ${`refund-check:${refundId}:1`}`;
    events.push(check!.id);
    await owner`UPDATE webhook_events SET received_at = now() - interval '1 second' WHERE id = ${check!.id}::uuid`;
    later = 'pending';
    expect(await run([check!.id])).toMatchObject({ processed: 1 });
    expect(await marked(refundId)).toEqual({
      status: 'processing',
      submitted: true,
      attention: 'provider_no_answer',
    });
    // Rule 15: the amount stays held, so a second full refund is refused.
    await expect(requested(paid.transactionId, 250)).rejects.toMatchObject({ code: '23514' });
    later = 'succeeded';
    answer = 'succeeded';
  });

  test('the give-up age is billing.refund_give_up_days, read in the same query (P-1008)', async () => {
    answer = 'pending';
    const set = (value: string) =>
      owner`UPDATE remote_config SET value = ${value}::text::jsonb
             WHERE key = 'billing.refund_give_up_days'`;
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 250);
    try {
      expect(await run([eventId])).toMatchObject({ processed: 1 });
      // Ten days old: under the coded 45, past a 7-day setting.
      await owner`UPDATE refunds SET created_at = now() - interval '10 days' WHERE id = ${refundId}::uuid`;
      await set('7');
      const [check] = await worker.sql<{ id: string }[]>`
        SELECT id::text AS id FROM webhook_events WHERE event_id = ${`refund-check:${refundId}:1`}`;
      events.push(check!.id);
      await owner`UPDATE webhook_events SET received_at = now() - interval '1 second' WHERE id = ${check!.id}::uuid`;
      later = 'pending';
      expect(await run([check!.id])).toMatchObject({ processed: 1 });
      expect(await marked(refundId)).toMatchObject({ attention: 'provider_no_answer' });
    } finally {
      await set('45');
      later = 'succeeded';
      answer = 'succeeded';
    }
  });
  // P-1340 (TRX-1115): a refund that failed or waits for an admin raises one `job.failed`.
  const dueCheck = async (refundId: string, attempt: number) => {
    const [check] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events
       WHERE event_id = ${`refund-check:${refundId}:${attempt}`}`;
    events.push(check!.id);
    await owner`UPDATE webhook_events SET received_at = now() - interval '1 second' WHERE id = ${check!.id}::uuid`;
    return check!.id;
  };

  test('a refund given up on raises one job.failed; a retry raises no second (P-1340)', async () => {
    const admin = await testAdminHolding(owner, ['jobs.read']);
    const notifier = postgresFailureNotifier(worker);
    answer = 'pending';
    try {
      const paid = await subscribed();
      const { refundId, eventId } = await requested(paid.transactionId, 250);
      expect(await run([eventId], notifier)).toMatchObject({ processed: 1 });
      // Still processing and young: no notice yet.
      expect(await admin.jobFailed('billing.sync', `refund:${refundId}`)).toBe(0);
      await owner`UPDATE refunds SET created_at = now() - interval '46 days' WHERE id = ${refundId}::uuid`;
      later = 'pending';
      expect(await run([await dueCheck(refundId, 1)], notifier)).toMatchObject({ processed: 1 });
      expect(await marked(refundId)).toMatchObject({ attention: 'provider_no_answer' });
      expect(await admin.jobFailed('billing.sync', `refund:${refundId}`)).toBe(1);
      expect(await admin.notices(`job.failed:billing.sync:refund:${refundId}`)).toEqual([
        expect.objectContaining({ type: 'job.failed', title: 'billing.sync' }),
      ]);
      // The same refund looked at again (a retry of its check): still one notice.
      const [again] = await worker.sql<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
        VALUES ('flutterwave', ${`refund-check:${refundId}:9`}, 'refund.check', true,
                ${JSON.stringify({ source: 'refund-check', data: { refund_id: refundId } })}::jsonb)
        RETURNING id::text AS id`;
      events.push(again!.id);
      expect(await run([again!.id], notifier)).toMatchObject({ processed: 1 });
      expect(await admin.jobFailed('billing.sync', `refund:${refundId}`)).toBe(1);
    } finally {
      later = 'succeeded';
      answer = 'succeeded';
      await admin.remove();
    }
  });

  test('a refused refund raises its notice; a settled one raises none (P-1340)', async () => {
    const raised: string[] = [];
    const notifier: FailureNotifier = {
      jobFailed: ({ job, jobId, reason }) => {
        raised.push(`${job} ${jobId} ${reason}`);
        return Promise.resolve({ notified: 1 });
      },
    };
    const paid = await subscribed();
    answer = 'refuse';
    const refused = await requested(paid.transactionId, 100);
    expect(await run([refused.eventId], notifier)).toMatchObject({ processed: 1 });
    answer = 'succeeded';
    const done = await requested(paid.transactionId, 100);
    expect(await run([done.eventId], notifier)).toMatchObject({ processed: 1 });
    expect(await refund(done.refundId)).toMatchObject({ status: 'succeeded' });
    expect(raised).toEqual([`billing.sync refund:${refused.refundId} item_stuck`]);
  });

  test('a notice that cannot be written is logged; the refund stands (P-1340)', async () => {
    const notifier: FailureNotifier = {
      jobFailed: () => Promise.reject(new Error('notice store down')),
    };
    const paid = await subscribed();
    answer = 'refuse';
    try {
      const refused = await requested(paid.transactionId, 100);
      expect(await run([refused.eventId], notifier)).toMatchObject({ processed: 1, failed: 0 });
      expect(await refund(refused.refundId)).toMatchObject({ status: 'failed' });
      expect(logger.lines).toContainEqual(
        expect.objectContaining({
          level: 'error',
          message: 'billing.sync could not raise a refund notice',
          fields: { event: refused.eventId, error: 'Error' },
        }),
      );
    } finally {
      answer = 'succeeded';
    }
  });

  // P-1405 (TRX-1180): the attempt is replayed for a vendor read it lacks, and the refund's marker is
  // committed outside the attempt. So the re-verify is answered before the marker, and nothing is
  // read between the marker and the refund call (refund-sync.ts, `mark`).
  test("P-1405, P-1407: the re-verify is answered before the refund is marked; the refund is asked once, right after the marker, and recorded as this run's own", async () => {
    answer = 'succeeded';
    const paid = await subscribed();
    const { refundId, eventId } = await requested(paid.transactionId, 250);
    const order: string[] = [];
    const lookupsBefore = lookups;
    const marker = async () => {
      const [row] = await owner<{ marked: boolean }[]>`
        SELECT submitted_at IS NOT NULL AS marked FROM refunds WHERE id = ${refundId}::uuid`;
      return row!.marked ? 'marked' : 'unmarked';
    };
    const tracing: FlutterwaveClient = {
      ...flutterwave,
      verifyByReference: async (ref) => {
        order.push(`verify, ${await marker()}`);
        return flutterwave.verifyByReference(ref);
      },
    };
    const tracingRefunds: FlutterwaveRefunds = {
      ...flutterwaveRefunds,
      refund: async (input) => {
        order.push(`refund, ${await marker()}`);
        return flutterwaveRefunds.refund(input);
      },
    };
    const outcome = await syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat: { subscriber: () => Promise.resolve(null) },
        flutterwave: tracing,
        deployment: 'sandbox',
        refunds: { flutterwaveRefunds: tracingRefunds, revenueCatRefunds },
        logger,
        notify: () => Promise.resolve(),
      },
      { onlyEvents: [eventId] },
    );
    expect(outcome).toMatchObject({ processed: 1, failed: 0 });
    expect(order).toEqual(['verify, unmarked', 'refund, marked']);
    // P-1407: the refund, made between two attempts, is recorded as this run's own: never looked up
    // as a lost answer.
    expect(lookups).toBe(lookupsBefore);
    expect(await refund(refundId)).toMatchObject({ status: 'succeeded', done: true });
    const [stop] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events
       WHERE event_id = ${`stop:${(await ledger(paid.user)).provider}`}`;
    if (stop) events.push(stop.id);
  });
});

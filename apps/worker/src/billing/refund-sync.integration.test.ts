import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  FlutterwaveQueryError,
  type FlutterwaveClient,
  type FlutterwaveRefunds,
  type RefundState,
  type RevenueCatRefunds,
  type VerifiedPayment,
} from '@1minitman/billing';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createWorkerSystemRefunds } from './refund-request';
import { syncRevenueCatEvents } from './revenuecat-sync';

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
  let answer: RefundState | 'refuse' = 'succeeded';
  let later: RefundState | null = 'succeeded';
  const googleRefunds: [string, string][] = [];
  const flutterwave: FlutterwaveClient = {
    environment: 'sandbox',
    createPaymentLink: () => Promise.reject(new Error('not used')),
    verifyByReference: (ref) => Promise.resolve(payments.get(ref) ?? null),
    subscriptionOf: (id) => Promise.resolve(`9${id}`),
    cancelSubscription: () => Promise.resolve(),
  };
  const flutterwaveRefunds: FlutterwaveRefunds = {
    refund: ({ flutterwaveTransactionId, amountUsdCents }) => {
      if (answer === 'refuse') return Promise.reject(new FlutterwaveQueryError(400));
      asked.push({ id: flutterwaveTransactionId, cents: amountUsdCents });
      return Promise.resolve({ refundId: `77${asked.length}`, state: answer });
    },
    refundState: () => Promise.resolve(later),
  };
  const revenueCatRefunds: RevenueCatRefunds = {
    refundGooglePurchase: (user, tx) => {
      googleRefunds.push([user, tx]);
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

  const run = (ids: string[]) =>
    syncRevenueCatEvents(
      {
        database: worker,
        revenueCat: { subscriber: () => Promise.resolve(null) },
        flutterwave,
        deployment: 'sandbox',
        refunds: { flutterwaveRefunds, revenueCatRefunds },
        logger,
        notify: () => Promise.resolve(),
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
});

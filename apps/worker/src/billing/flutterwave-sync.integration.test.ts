import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { FlutterwaveClient, VerifiedPayment } from '@1minitman/billing';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { expiryOf } from './flutterwave-sync';
import { syncRevenueCatEvents } from './revenuecat-sync';

// MOD-10-API-04a (P-0512; rules 1, 3, 4, 19; TRX-302; GAP-MOD10-48) on PostgreSQL with 0115's
// grant functions: a Flutterwave payment, asked about again through a fake client, applied once
// whichever of its webhook and the verify hand-off arrives first, or both at once.

describe.skipIf(!databaseTestsReady || !migrationUrl)('billing.sync for Flutterwave', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const events: string[] = [];
  const payments = new Map<string, VerifiedPayment>();
  const flutterwave: FlutterwaveClient = {
    environment: 'sandbox',
    createPaymentLink: () => Promise.reject(new Error('not used')),
    verifyByReference: (ref) => Promise.resolve(payments.get(ref) ?? null),
    subscriptionOf: (id) => Promise.resolve(`sub-${id}`),
  };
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
    if (members.length > 0) {
      const ids = members;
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
      createdAt: '2026-12-14T10:00:00.000Z',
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

  test('card expiry: MM/YY only', () => {
    expect(expiryOf('09/31')).toEqual({ month: 9, year: 2031 });
    expect(expiryOf('13/31')).toEqual({ month: null, year: null });
    expect(expiryOf(null)).toEqual({ month: null, year: null });
  });
});

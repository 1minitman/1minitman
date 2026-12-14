import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type {
  FlutterwaveClient,
  FlutterwaveSubscriptionControl,
  VerifiedPayment,
} from '@1minitman/billing';
import { createDatabase, requestWebBillingHandoff, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { syncRevenueCatEvents } from './revenuecat-sync';

// MOD-10-API-09 (P-0522, TRX-310; MOD-05 rules 11–13, MOD-16 erasure) on PostgreSQL: the web-plan
// hand-offs request_web_billing_handoff() (0127) stores, applied by billing.sync through fake
// Flutterwave clients. A suspension pauses a charging plan (cancelled at Flutterwave, `paused`
// here) and the lift re-activates it; an erasure cancels it and marks the deletion.

describe.skipIf(!databaseTestsReady || !migrationUrl)('billing.sync: web-plan hand-offs', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const payments = new Map<string, VerifiedPayment>();
  const cancelled: string[] = [];
  const activated: string[] = [];
  const flutterwave: FlutterwaveClient = {
    environment: 'sandbox',
    createPaymentLink: () => Promise.reject(new Error('not used')),
    verifyByReference: (ref) => Promise.resolve(payments.get(ref) ?? null),
    subscriptionOf: (id) => Promise.resolve(`9${id}`),
    cancelSubscription: (id) => {
      cancelled.push(id);
      return Promise.resolve();
    },
  };
  const control: FlutterwaveSubscriptionControl = {
    activateSubscription: (id) => {
      activated.push(id);
      return Promise.resolve();
    },
  };
  const revenueCat = { subscriber: () => Promise.resolve(null) };
  const logger = recordingLogger();
  let price = '';

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
    const [row] = await worker.sql<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE pr.provider = 'flutterwave' AND pr.valid_to IS NULL AND p.code = 'premium_monthly'`;
    price = row!.id;
  });
  afterAll(async () => {
    if (members.length > 0) {
      const ids = members;
      await owner`DELETE FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ANY(${ids}::text[])
                     OR payload -> 'data' ->> 'tx_ref' LIKE 'fwh.%'`;
      await owner`DELETE FROM account_deletions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM payment_methods WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                    (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`fwh-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    await setMemberRoleForTest(id, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    return id;
  };
  const run = (ids: string[], withControl = true) =>
    syncRevenueCatEvents(
      {
        database: worker,
        revenueCat,
        flutterwave,
        subscriptionControl: withControl ? control : null,
        deployment: 'sandbox',
        logger,
        notify: () => Promise.resolve(),
      },
      { onlyEvents: ids },
    );
  /** A Premium plan paid on the web: its subscription row and Flutterwave id. */
  const subscribed = async (user: string) => {
    const txRef = `fwh.${crypto.randomUUID()}`;
    payments.set(txRef, {
      id: String(Math.floor(Math.random() * 1e9)),
      txRef,
      status: 'successful',
      amountUsdCents: 250,
      currency: 'USD',
      customerEmail: `FWH-${user}@example.invalid`,
      paymentType: 'card',
      card: { token: `flw-t1-${txRef}`, last4: '4081', brand: 'VISA', expiry: '09/31' },
      memberId: user,
      priceId: price,
      createdAt: '2026-12-14T10:00:00.000Z',
    });
    const [ev] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`verify:${txRef}`}, 'charge.completed', true,
              ${JSON.stringify({ event: 'charge.completed', data: { tx_ref: txRef } })}::jsonb)
      RETURNING id::text AS id`;
    expect(await run([ev!.id])).toMatchObject({ processed: 1 });
    const [sub] = await worker.sql<{ id: string; provider: string }[]>`
      SELECT id::text AS id, provider_subscription_id AS provider
        FROM subscriptions WHERE user_id = ${user}::uuid`;
    return sub!;
  };
  /** The hand-off as the MOD-05 and MOD-16 adapters store it; its webhook_events row id. */
  const handOff = async (
    user: string,
    kind: 'pause' | 'resume' | 'cancel_at_period_end' | 'erasure_cancel',
  ) => {
    const eventId = await requestWebBillingHandoff(worker.db, {
      memberId: user,
      kind,
      requestedBy: 'test',
    });
    if (!eventId) return null;
    const [row] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events
       WHERE provider = 'flutterwave' AND event_id = ${eventId}`;
    return row!.id;
  };
  const subOf = async (user: string) =>
    (
      await worker.sql<
        { status: string; paused: boolean; reason: string | null; ending: boolean }[]
      >`
        SELECT status::text AS status, paused_at IS NOT NULL AS paused, paused_reason AS reason,
               cancel_at_period_end AS ending
          FROM subscriptions WHERE user_id = ${user}::uuid`
    ).map((r) => ({ ...r }));
  const eventsOf = async (user: string) =>
    (
      await worker.sql<{ event: string }[]>`
        SELECT e.event::text AS event FROM subscription_events e
          JOIN subscriptions s ON s.id = e.subscription_id
         WHERE s.user_id = ${user}::uuid ORDER BY e.occurred_at, e.id`
    ).map((r) => r.event);

  test('rule 11: a suspension pauses a charging web plan: stopped at Flutterwave once, `paused` here; twice is once', async () => {
    const user = await member();
    const sub = await subscribed(user);
    const first = await handOff(user, 'pause');
    expect(first).toMatch(/.+/);
    expect(await run([first!])).toMatchObject({ processed: 1 });
    const again = await handOff(user, 'pause');
    expect(await run([again!])).toMatchObject({ processed: 1 });
    expect({
      stops: cancelled.filter((c) => c === sub.provider).length,
      sub: await subOf(user),
      events: (await eventsOf(user)).filter((e) => e === 'paused').length,
    }).toEqual({
      stops: 1,
      sub: [{ status: 'paused', paused: true, reason: 'suspension', ending: false }],
      events: 1,
    });
  });

  test('rule 12: the lift re-activates it once and the status before the pause comes back', async () => {
    const user = await member();
    const sub = await subscribed(user);
    expect(await run([(await handOff(user, 'pause'))!])).toMatchObject({ processed: 1 });
    expect(await run([(await handOff(user, 'resume'))!])).toMatchObject({ processed: 1 });
    expect(await run([(await handOff(user, 'resume'))!])).toMatchObject({ processed: 1 });
    expect({
      activations: activated.filter((a) => a === sub.provider).length,
      sub: await subOf(user),
      events: (await eventsOf(user)).filter((e) => e === 'paused' || e === 'resumed'),
    }).toEqual({
      activations: 1,
      sub: [{ status: 'active', paused: false, reason: null, ending: false }],
      events: ['paused', 'resumed'],
    });
  });

  test('a plan the member had cancelled is paused and resumed without asking Flutterwave; it stays cancelled', async () => {
    const user = await member();
    const sub = await subscribed(user);
    expect(await run([(await handOff(user, 'cancel_at_period_end'))!])).toMatchObject({
      processed: 1,
    });
    const stopsBefore = cancelled.filter((c) => c === sub.provider).length;
    expect(await run([(await handOff(user, 'pause'))!])).toMatchObject({ processed: 1 });
    expect(await run([(await handOff(user, 'resume'))!])).toMatchObject({ processed: 1 });
    expect({
      stopsAfterCancel: stopsBefore,
      stops: cancelled.filter((c) => c === sub.provider).length,
      activations: activated.filter((a) => a === sub.provider).length,
      sub: await subOf(user),
    }).toEqual({
      stopsAfterCancel: 1,
      stops: 1,
      activations: 0,
      sub: [{ status: 'cancelled', paused: false, reason: null, ending: true }],
    });
  });

  test('review: a plan in grace counts as charging (Flutterwave may retry it): stopped on pause, re-activated at the lift, back in grace', async () => {
    const user = await member();
    const sub = await subscribed(user);
    await owner`UPDATE subscriptions SET status = 'grace', grace_ends_at = now() + interval '5 days'
                 WHERE user_id = ${user}::uuid`;
    expect(await run([(await handOff(user, 'pause'))!])).toMatchObject({ processed: 1 });
    const paused = (await subOf(user))[0];
    expect(await run([(await handOff(user, 'resume'))!])).toMatchObject({ processed: 1 });
    expect({
      stops: cancelled.filter((c) => c === sub.provider).length,
      activations: activated.filter((a) => a === sub.provider).length,
      paused,
      after: (await subOf(user))[0],
    }).toEqual({
      stops: 1,
      activations: 1,
      paused: { status: 'paused', paused: true, reason: 'suspension', ending: false },
      after: { status: 'grace', paused: false, reason: null, ending: false },
    });
  });

  test('review: an active plan set to end (cancel at period end) is not charging: no stop on pause, no re-activation at the lift; it stays set to end', async () => {
    const user = await member();
    const sub = await subscribed(user);
    await owner`UPDATE subscriptions SET cancel_at_period_end = true WHERE user_id = ${user}::uuid`;
    const stopsBefore = cancelled.filter((c) => c === sub.provider).length;
    expect(await run([(await handOff(user, 'pause'))!])).toMatchObject({ processed: 1 });
    const paused = (await subOf(user))[0];
    expect(await run([(await handOff(user, 'resume'))!])).toMatchObject({ processed: 1 });
    expect({
      stops: cancelled.filter((c) => c === sub.provider).length - stopsBefore,
      activations: activated.filter((a) => a === sub.provider).length,
      paused,
      after: (await subOf(user))[0],
    }).toEqual({
      stops: 0,
      activations: 0,
      paused: { status: 'paused', paused: true, reason: 'suspension', ending: true },
      after: { status: 'active', paused: false, reason: null, ending: true },
    });
  });

  test('without the re-activation client a resume fails for a retry and the plan stays paused', async () => {
    const user = await member();
    await subscribed(user);
    expect(await run([(await handOff(user, 'pause'))!])).toMatchObject({ processed: 1 });
    const resume = (await handOff(user, 'resume'))!;
    expect(await run([resume], false)).toMatchObject({ processed: 0 });
    const [row] = await worker.sql<{ status: string }[]>`
      SELECT status FROM webhook_events WHERE id = ${resume}::uuid`;
    expect({ event: row!.status, sub: (await subOf(user))[0]!.status }).toEqual({
      event: 'failed',
      sub: 'paused',
    });
  });

  test('MOD-16: an erasure cancels the web plan at its period end and marks the deletion', async () => {
    const user = await member();
    const sub = await subscribed(user);
    await owner`
      INSERT INTO account_deletions (user_id, scheduled_for, source)
      VALUES (${user}, now() + interval '14 days', 'admin_erase')`;
    expect(await run([(await handOff(user, 'erasure_cancel'))!])).toMatchObject({ processed: 1 });
    const [deletion] = await worker.sql<{ marked: boolean }[]>`
      SELECT web_billing_cancelled_at IS NOT NULL AS marked FROM account_deletions
       WHERE user_id = ${user}::uuid`;
    expect({
      stops: cancelled.filter((c) => c === sub.provider).length,
      sub: (await subOf(user))[0],
      marked: deletion!.marked,
    }).toEqual({
      stops: 1,
      sub: { status: 'cancelled', paused: false, reason: null, ending: true },
      marked: true,
    });
  });

  test('AD-25: a member with no web plan gets no hand-off (a store plan keeps billing)', async () => {
    const user = await member();
    expect([
      await handOff(user, 'pause'),
      await handOff(user, 'resume'),
      await handOff(user, 'erasure_cancel'),
    ]).toEqual([null, null, null]);
  });
});

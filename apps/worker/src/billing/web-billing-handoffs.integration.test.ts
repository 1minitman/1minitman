import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  createFlutterwaveSubscriptionControl,
  type FlutterwaveClient,
  type FlutterwaveSubscriptionControl,
  type VerifiedPayment,
} from '@1minitman/billing';
import { createDatabase, requestWebBillingHandoff, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { syncRevenueCatEvents } from './revenuecat-sync';
import { eventLockForTests } from './event-lock-test-support';

const eventLock = eventLockForTests();

// MOD-10-API-09 (P-0522, TRX-310; MOD-05 rules 11–13, MOD-16 erasure) on PostgreSQL: the web-plan
// hand-offs request_web_billing_handoff() (0127) stores, applied by billing.sync through fake
// Flutterwave clients. A suspension pauses a charging plan (cancelled at Flutterwave, `paused`
// here) and the lift re-activates it; an erasure cancels it and marks the deletion. P-0875: A19's
// admin pause, unpause, cancel, resume and downgrade through the same paths.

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
    // P-1292: recurring charges are verified by id; nothing is listed unless a test says so.
    verifyById: (id) =>
      Promise.resolve([...payments.values()].find((payment) => payment.id === id) ?? null),
    subscriptionIdsOf: () => Promise.resolve([]),
    chargeIdsOf: () => Promise.resolve([]),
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
    await eventLock.close();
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
  const run = (ids: string[], withControl: boolean | FlutterwaveSubscriptionControl = true) =>
    syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat,
        flutterwave,
        subscriptionControl: withControl === true ? control : withControl || null,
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

  test('P-1026: when the active list cannot be read, the lift is never sent blind: it fails for a retry and the plan stays paused', async () => {
    const user = await member();
    await subscribed(user);
    expect(await run([(await handOff(user, 'pause'))!])).toMatchObject({ processed: 1 });
    const sent: string[] = [];
    const unchecked = createFlutterwaveSubscriptionControl({
      secretKey: 'FLWSECK_TEST-not-a-real-key-X',
      fetch: ((url: string, init?: RequestInit) => {
        sent.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`);
        return Promise.resolve(new Response('', { status: 503 }));
      }) as typeof fetch,
    });
    const resume = (await handOff(user, 'resume'))!;
    expect(await run([resume], unchecked)).toMatchObject({ processed: 0 });
    // Not permanent: webhooks.retry sends it back, and raises job.failed at its attempt cap.
    const [row] = await worker.sql<{ status: string; last: Record<string, unknown> }[]>`
      SELECT status, attempt_log -> -1 AS last FROM webhook_events WHERE id = ${resume}::uuid`;
    expect({
      event: row!.status,
      last: row!.last,
      sub: (await subOf(user))[0]!.status,
      sent,
    }).toEqual({
      event: 'failed',
      last: { at: expect.any(String), error: 'FlutterwaveUncheckedError' },
      sub: 'paused',
      sent: ['GET https://api.flutterwave.com/v3/subscriptions'],
    });
  });

  test('P-1036: a signed vendor row naming a hand-off as its source is refused for good and changes nothing', async () => {
    const user = await member();
    const sub = await subscribed(user);
    const before = cancelled.length;
    const [forged] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`charge.completed:${crypto.randomUUID()}`}, 'charge.completed', true,
              ${JSON.stringify({
                event: 'charge.completed',
                source: 'stop',
                data: {
                  tx_ref: 'fwh.forged',
                  provider_subscription_id: sub.provider,
                  member_id: user,
                },
              })}::jsonb)
      RETURNING id::text AS id`;
    expect(await run([forged!.id])).toMatchObject({ processed: 0 });
    const [row] = await worker.sql<{ status: string; last: Record<string, unknown> }[]>`
      SELECT status, attempt_log -> -1 AS last FROM webhook_events WHERE id = ${forged!.id}::uuid`;
    expect(row).toMatchObject({
      status: 'failed',
      last: { error: 'forged_source', permanent: true },
    });
    expect(cancelled.length).toBe(before);
    expect((await subOf(user))[0]!.status).toBe('active');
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

  // P-0875 (TRX-650; coordinator rulings of 23 Dec 2026): A19's admin actions, stored as the admin
  // API stores them (one row per request), applied by the same paths.

  /** An admin's hand-off as `requestSubscriptionAction` stores it; its webhook_events row id. */
  const adminHandOff = async (user: string, action: string, source: string, data: object = {}) => {
    const [sub] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM subscriptions WHERE user_id = ${user}::uuid`;
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`admin_${action}:${sub!.id}:${crypto.randomUUID()}`},
              ${`subscription.admin_${action}`}, true,
              ${JSON.stringify({ source, data: { subscription_id: sub!.id, member_id: user, requested_by: 'admin:test', ...data } })}::jsonb)
      RETURNING id::text AS id`;
    return row!.id;
  };
  const statusOf = async (event: string) =>
    (
      await worker.sql<{ status: string }[]>`
        SELECT status FROM webhook_events WHERE id = ${event}::uuid`
    )[0]!.status;

  test('Q3: an admin pause is `admin`; a suspension’s lift leaves it, the admin’s unpause ends it', async () => {
    const user = await member();
    const sub = await subscribed(user);
    const pause = await adminHandOff(user, 'pause', 'pause', { paused_reason: 'admin' });
    expect(await run([pause])).toMatchObject({ processed: 1 });
    expect((await subOf(user))[0]).toEqual({
      status: 'paused',
      paused: true,
      reason: 'admin',
      ending: false,
    });
    const lift = (await handOff(user, 'resume'))!;
    expect(await run([lift])).toMatchObject({ processed: 0 });
    expect({ event: await statusOf(lift), sub: (await subOf(user))[0]!.reason }).toEqual({
      event: 'failed',
      sub: 'admin',
    });
    const unpause = await adminHandOff(user, 'unpause', 'resume', { paused_reason: 'admin' });
    expect(await run([unpause])).toMatchObject({ processed: 1 });
    expect({
      activations: activated.filter((a) => a === sub.provider).length,
      sub: (await subOf(user))[0],
    }).toEqual({
      activations: 1,
      sub: { status: 'active', paused: false, reason: null, ending: false },
    });
  });

  test('Q3: an admin’s unpause does not lift a suspension’s pause', async () => {
    const user = await member();
    await subscribed(user);
    expect(await run([(await handOff(user, 'pause'))!])).toMatchObject({ processed: 1 });
    const unpause = await adminHandOff(user, 'unpause', 'resume', { paused_reason: 'admin' });
    expect(await run([unpause])).toMatchObject({ processed: 0 });
    expect({ event: await statusOf(unpause), sub: (await subOf(user))[0] }).toEqual({
      event: 'failed',
      sub: { status: 'paused', paused: true, reason: 'suspension', ending: false },
    });
  });

  test('Q4: an admin cancel records admin_request; the admin’s resume re-activates it and clears it; twice is once', async () => {
    const user = await member();
    const sub = await subscribed(user);
    const cancel = await adminHandOff(user, 'cancel', 'cancel', { reasons: ['admin_request'] });
    expect(await run([cancel])).toMatchObject({ processed: 1 });
    const [cancelledRow] = await worker.sql<
      { reasons: string[]; details: Record<string, unknown> }[]
    >`
      SELECT s.cancel_reasons AS reasons, e.details FROM subscriptions s
        JOIN subscription_events e ON e.subscription_id = s.id AND e.event = 'cancel_scheduled'
       WHERE s.user_id = ${user}::uuid`;
    expect(cancelledRow).toMatchObject({
      reasons: ['admin_request'],
      details: { requested_by: 'admin:test' },
    });
    const resume = await adminHandOff(user, 'resume', 'uncancel');
    expect(await run([resume])).toMatchObject({ processed: 1 });
    const again = await adminHandOff(user, 'resume', 'uncancel');
    expect(await run([again])).toMatchObject({ processed: 1 });
    const [row] = await worker.sql<{ reasons: string[]; cancelled_at: Date | null }[]>`
      SELECT cancel_reasons AS reasons, cancelled_at FROM subscriptions WHERE user_id = ${user}::uuid`;
    expect({
      activations: activated.filter((a) => a === sub.provider).length,
      sub: (await subOf(user))[0],
      row,
      events: (await eventsOf(user)).filter((e) => e === 'cancel_scheduled' || e === 'uncancelled'),
    }).toEqual({
      activations: 1,
      sub: { status: 'active', paused: false, reason: null, ending: false },
      row: { reasons: [], cancelled_at: null },
      events: ['cancel_scheduled', 'uncancelled'],
    });
  });

  test('Q2, Q4: an admin downgrade is scheduled; the admin’s resume drops it and records what it undid', async () => {
    const user = await member();
    await subscribed(user);
    // A Gold plan, so it can go down to Premium.
    await owner`UPDATE subscriptions SET plan_code = 'gold' WHERE user_id = ${user}::uuid`;
    const change = await adminHandOff(user, 'change', 'downgrade', { plan: 'premium' });
    expect(await run([change])).toMatchObject({ processed: 1 });
    const [scheduled] = await worker.sql<{ plan: string | null }[]>`
      SELECT scheduled_plan_code::text AS plan FROM subscriptions WHERE user_id = ${user}::uuid`;
    expect(scheduled!.plan).toBe('premium');
    expect(await run([await adminHandOff(user, 'resume', 'uncancel')])).toMatchObject({
      processed: 1,
    });
    const [after] = await worker.sql<{ plan: string | null; ending: boolean; undid: string }[]>`
      SELECT s.scheduled_plan_code::text AS plan, s.cancel_at_period_end AS ending,
             e.details ->> 'undid' AS undid
        FROM subscriptions s
        JOIN subscription_events e ON e.subscription_id = s.id AND e.event = 'uncancelled'
       WHERE s.user_id = ${user}::uuid`;
    expect(after).toEqual({ plan: null, ending: false, undid: 'downgrade' });
  });

  test('P-0935: the member’s own cancel, then their own undo (as the API stores it): re-activated, the cancel cleared, recorded as theirs', async () => {
    const user = await member();
    await subscribed(user);
    const [sub] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM subscriptions WHERE user_id = ${user}::uuid`;
    const own = async (kind: string, data: object) => {
      const [row] = await worker.sql<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
        VALUES ('flutterwave', ${`${kind}:${sub!.id}:${crypto.randomUUID()}`},
                ${`subscription.${kind}`}, true,
                ${JSON.stringify({ source: kind, data: { subscription_id: sub!.id, member_id: user, ...data } })}::jsonb)
        RETURNING id::text AS id`;
      return row!.id;
    };
    expect(await run([await own('cancel', { reasons: ['break'] })])).toMatchObject({
      processed: 1,
    });
    expect(await run([await own('uncancel', { requested_by: `member:${user}` })])).toMatchObject({
      processed: 1,
    });
    const [after] = await worker.sql<
      { ending: boolean; reasons: string[]; undid: string; by: string }[]
    >`
      SELECT s.cancel_at_period_end AS ending, s.cancel_reasons::text[] AS reasons,
             e.details ->> 'undid' AS undid, e.details ->> 'requested_by' AS by
        FROM subscriptions s
        JOIN subscription_events e ON e.subscription_id = s.id AND e.event = 'uncancelled'
       WHERE s.user_id = ${user}::uuid`;
    expect({ ...after }).toEqual({
      ending: false,
      reasons: [],
      undid: 'cancel',
      by: `member:${user}`,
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

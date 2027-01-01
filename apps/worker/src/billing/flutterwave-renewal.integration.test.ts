import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type FlutterwaveClient, type VerifiedPayment } from '@1minitman/billing';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type { FailureNotifier, JobFailure } from '../platform/failure-notifier';
import { runBillingGrace } from './grace';
import { RENEWAL_WATCH_BATCH, runRenewalWatch } from './renewal-watch';
import { syncRevenueCatEvents } from './revenuecat-sync';
import { eventLockForTests } from './event-lock-test-support';

const eventLock = eventLockForTests();

// P-1292 (TRX-1066; GAP-MOD10-124; rules 3, 4, 9) on PostgreSQL with 0115's grant functions:
// Flutterwave's own recurring charges on a web plan, through billing.sync and billing.renewal_watch.
// Every fixture (F1–F14 of the P-1292 design) is built from Flutterwave's documented payloads and
// NEEDS SANDBOX CONFIRMATION (A4): what a recurring charge carries (reference, meta, subscription)
// is not stated by the documentation.

const DAY = 86_400_000;
const HOUR = 3_600_000;

describe.skipIf(!databaseTestsReady || !migrationUrl)('billing.sync: web renewals (P-1292)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const events: string[] = [];
  /** Flutterwave's view, per charge id. */
  const charges = new Map<string, VerifiedPayment>();
  const subscriptionOfCharge = new Map<string, string>();
  const activeByEmail = new Map<string, string[]>();
  const cancelledByEmail = new Map<string, string[]>();
  const chargesByEmail = new Map<string, string[]>();
  /** Addresses whose charge listing fails (Flutterwave down for them). */
  const down = new Set<string>();
  /** Charges whose verify fails (Flutterwave down for them). */
  const unreadable = new Set<string>();
  const flutterwave: FlutterwaveClient = {
    environment: 'sandbox',
    createPaymentLink: () => Promise.reject(new Error('not used')),
    // Our checkout's first payment is verified by its reference (the checkout path).
    verifyByReference: (ref) =>
      Promise.resolve([...charges.values()].find((c) => c.txRef === ref) ?? null),
    subscriptionOf: (id) => Promise.resolve(subscriptionOfCharge.get(id) ?? null),
    cancelSubscription: () => Promise.resolve(),
    verifyById: (id) =>
      unreadable.has(id)
        ? Promise.reject(new Error('Flutterwave did not answer'))
        : Promise.resolve(charges.get(id) ?? null),
    subscriptionIdsOf: (email, status) =>
      Promise.resolve(
        (status === 'active' ? activeByEmail : cancelledByEmail).get(email.toLowerCase()) ?? [],
      ),
    chargeIdsOf: (email) =>
      down.has(email.toLowerCase())
        ? Promise.reject(new Error('Flutterwave did not answer'))
        : Promise.resolve(chargesByEmail.get(email.toLowerCase()) ?? []),
  };
  const logger = recordingLogger();
  let premium: { id: string; amount: number };

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 2, onnotice: () => {} });
    const [row] = await owner<{ id: string; amount: number }[]>`
      SELECT pr.id::text AS id, pr.amount_usd_cents::int AS amount
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave' AND pr.valid_to IS NULL
       ORDER BY pr.version DESC LIMIT 1`;
    premium = row!;
  });
  afterAll(async () => {
    await eventLock.close();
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
    await owner`DELETE FROM webhook_events WHERE id = ANY(${events}::uuid[])
                   OR event_id LIKE 'renewal-%' AND payload::text LIKE ${'%rnw-%'}`;
    await owner.end();
    await worker.close();
  });

  const emailOf = (user: string) => `rnw-${user}@example.invalid`;
  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${emailOf(id)}, 'Test', 'active', 10)`;
    members.push(id);
    await setMemberRoleForTest(id, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    return id;
  };
  const flwId = () => String(1e8 + Math.floor(Math.random() * 8e8));

  /** A Premium web plan as billing.sync leaves it, its grant ending at the period end. */
  const webPlan = async (
    user: string,
    over: { ends: Date; status?: string; ending?: boolean } = { ends: new Date() },
  ) => {
    const provider = flwId();
    const status = over.status ?? 'active';
    const start = new Date(over.ends.getTime() - 30 * DAY);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 environment, status, current_period_start, current_period_end,
                                 cancel_at_period_end, cancelled_at, grace_ends_at)
      VALUES (${user}, 'premium', ${premium.id}, 'flutterwave', ${provider}, 'sandbox',
              ${status}::subscription_status_t, ${start}, ${over.ends}, ${over.ending ?? false},
              ${over.ending ? start : null},
              ${status === 'grace' ? new Date(over.ends.getTime() + 7 * DAY) : null})
      RETURNING id::text AS id`;
    await owner`
      SELECT grant_entitlement(${user}::uuid, 'subscription'::grant_source_t, ${row!.id}::uuid,
                               'premium'::plan_t, ${start}::timestamptz, ${over.ends}::timestamptz,
                               'test'::text)`;
    return { id: row!.id, provider, ends: over.ends };
  };

  /** A charge as Flutterwave's verify-by-id answers it (D3, D8: its own reference, no meta). */
  const charge = (user: string, extra: Partial<VerifiedPayment> = {}) => {
    const id = flwId();
    charges.set(id, {
      id,
      txRef: `Links-${id}`,
      status: 'successful',
      amountUsdCents: premium.amount,
      currency: 'USD',
      customerEmail: emailOf(user),
      paymentType: 'card',
      card: null,
      memberId: null,
      priceId: null,
      createdAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      ...extra,
    });
    return id;
  };
  /** The stored webhook: the body names the charge id and, perhaps, a reference. */
  const webhook = async (id: string, txRef?: string) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`charge.completed:${id}`}, 'charge.completed', true,
              ${JSON.stringify({ event: 'charge.completed', data: { id: Number(id), ...(txRef === undefined ? {} : { tx_ref: txRef }) } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(row!.id);
    return row!.id;
  };
  const run = (ids: string[], deployment: 'sandbox' | 'production' = 'sandbox') =>
    syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat: { subscriber: () => Promise.resolve(null) },
        flutterwave,
        deployment,
        logger,
        notify: () => Promise.resolve(),
      },
      { onlyEvents: ids },
    );
  const row = async (id: string) => {
    const [r] = await owner<
      { status: string; start: Date; end: Date; grace: Date | null; ending: boolean }[]
    >`
      SELECT status::text AS status, current_period_start AS start, current_period_end AS end,
             grace_ends_at AS grace, cancel_at_period_end AS ending
        FROM subscriptions WHERE id = ${id}::uuid`;
    return r!;
  };
  const money = async (user: string) =>
    (
      await owner<
        {
          kind: string;
          status: string;
          key: string;
          failure: string | null;
          pending: boolean;
          sub: string | null;
        }[]
      >`
      SELECT kind::text AS kind, status::text AS status, idempotency_key AS key,
             failure_code AS failure, fulfilment_pending_at IS NOT NULL AS pending,
             subscription_id::text AS sub
        FROM transactions WHERE user_id = ${user}::uuid ORDER BY created_at, id`
    ).map((row) => ({ ...row }));
  const subEvents = async (id: string) =>
    (
      await owner<{ event: string }[]>`
        SELECT event::text AS event FROM subscription_events WHERE subscription_id = ${id}::uuid
         ORDER BY occurred_at, id`
    ).map((e) => e.event);
  const liveGrants = (sub: string) =>
    owner<{ starts: Date; ends: Date }[]>`
      SELECT starts_at AS starts, ends_at AS ends FROM entitlement_grants
       WHERE source = 'subscription' AND source_id = ${sub}::uuid AND revoked_at IS NULL`;
  const eventRow = async (id: string) =>
    (
      await owner<{ status: string; log: { error: string; permanent?: boolean }[] }[]>`
        SELECT status, attempt_log AS log FROM webhook_events WHERE id = ${id}::uuid`
    )[0]!;
  const stops = (provider: string) =>
    owner`SELECT 1 FROM webhook_events WHERE provider = 'flutterwave' AND event_id = ${`stop:${provider}`}`;
  // PostgreSQL's `+ interval '1 month'` in UTC (the worker's sessions): the same day next month,
  // clamped to that month's last day. A bare setUTCMonth() runs over instead (31 Jan → 3 Mar),
  // so F1 failed on the 29th to 31st of a month followed by a shorter one (P-1381).
  const plusMonth = (at: Date) => {
    const next = new Date(at);
    const day = next.getUTCDate();
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    next.setUTCDate(Math.min(day, last));
    return next;
  };

  test('plusMonth is the database month on every month end, leap day and year end (P-1381)', async () => {
    const days = [
      '2026-12-31T23:59:00.000Z',
      '2027-01-29T08:00:00.000Z',
      '2027-01-31T12:00:00.000Z',
      '2028-01-31T12:00:00.000Z',
      '2028-02-29T12:00:00.000Z',
      '2027-03-31T12:00:00.000Z',
      '2027-05-31T00:00:00.000Z',
      '2027-08-31T23:59:59.999Z',
      '2027-06-15T09:30:00.000Z',
    ];
    for (const at of days) {
      const [row] = await owner<{ next: Date }[]>`
        SELECT ((${at}::timestamptz AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' AS next`;
      expect({ at, next: plusMonth(new Date(at)).toISOString() }).toEqual({
        at,
        next: row!.next.toISOString(),
      });
    }
  });

  test('F1 (documented charge: its own reference, no meta): renewed once, from the later of the period end and the charge', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
    const id = charge(user);
    subscriptionOfCharge.set(id, plan.provider);
    const event = await webhook(id, `Links-${id}`);
    expect(await run([event])).toEqual({ processed: 1, failed: 0, waiting: false });
    const after = await row(plan.id);
    const paidAt = new Date(charges.get(id)!.createdAt!);
    expect(after.status).toBe('active');
    expect(after.start.getTime()).toBe(paidAt.getTime());
    expect(after.end.getTime()).toBe(plusMonth(paidAt).getTime());
    expect(await money(user)).toEqual([
      {
        kind: 'renewal',
        status: 'succeeded',
        key: `flutterwave:charge:${id}`,
        failure: null,
        pending: false,
        sub: plan.id,
      },
    ]);
    expect(await subEvents(plan.id)).toEqual(['renewed']);
    // Rule 4: one live grant, replaced, ending 24 hours past the new period end (ruling 5).
    const grants = await liveGrants(plan.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.ends.getTime()).toBe(after.end.getTime() + 24 * HOUR);
    const [role] = await owner<
      { plan: string }[]
    >`SELECT plan::text AS plan FROM users WHERE id = ${user}::uuid`;
    expect(role!.plan).toBe('premium');
  });

  test('F13: the webhook twice and the backstop hand-off apply the charge once', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
    const id = charge(user);
    subscriptionOfCharge.set(id, plan.provider);
    const first = await webhook(id);
    const [poll] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`renewal-poll:${id}`}, 'charge.completed', true,
              ${JSON.stringify({ source: 'renewal_poll', data: { id } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(poll!.id);
    const outcomes = await Promise.all([run([first]), run([poll!.id])]);
    expect(outcomes.map((o) => o.processed)).toEqual([1, 1]);
    const end = (await row(plan.id)).end.getTime();
    expect(await money(user)).toHaveLength(1);
    expect(await subEvents(plan.id)).toEqual(['renewed']);
    expect((await row(plan.id)).end.getTime()).toBe(end);
  });

  test('F2: our first reference reused by Flutterwave on a new charge is matched through it and renewed', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
    const ref = `fw.${crypto.randomUUID()}`;
    await owner`
      INSERT INTO transactions (user_id, subscription_id, product_id, price_id, provider,
                                provider_transaction_id, idempotency_key, kind, status,
                                amount_usd_cents, payment_method, environment, occurred_at)
      SELECT ${user}::uuid, ${plan.id}::uuid, product_id, id, 'flutterwave', ${flwId()},
             ${`flutterwave:${ref}`}, 'purchase', 'succeeded', amount_usd_cents, 'card', 'sandbox',
             now() - interval '30 days'
        FROM prices WHERE id = ${premium.id}::uuid`;
    // Flutterwave names no subscription for the recurring charge (S3): step 2 matches it.
    const id = charge(user, { txRef: ref });
    expect(await run([await webhook(id, ref)])).toMatchObject({ processed: 1, failed: 0 });
    expect(await subEvents(plan.id)).toEqual(['renewed']);
    expect((await money(user)).map((m) => m.kind)).toEqual(['purchase', 'renewal']);
  });

  test('F3: a charge with our first checkout meta copied is renewed: no subscription_exists, no stop', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
    const id = charge(user, { memberId: user, priceId: premium.id });
    subscriptionOfCharge.set(id, plan.provider);
    expect(await run([await webhook(id, `Links-${id}`)])).toMatchObject({ processed: 1 });
    expect(await subEvents(plan.id)).toEqual(['renewed']);
    expect((await money(user))[0]!.failure).toBeNull();
    expect(await stops(plan.provider)).toHaveLength(0);
  });

  test('F4: a charge with no reference at all is renewed', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
    const id = charge(user, { txRef: '' });
    subscriptionOfCharge.set(id, plan.provider);
    expect(await run([await webhook(id)])).toMatchObject({ processed: 1 });
    expect(await subEvents(plan.id)).toEqual(['renewed']);
  });

  test('F5, F6: a failed renewal starts grace from the period end; retries add rows; a later success recovers', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
    const failures = [1, 2, 3].map(() => {
      const id = charge(user, { status: 'failed' });
      subscriptionOfCharge.set(id, plan.provider);
      return id;
    });
    for (const id of failures)
      expect(await run([await webhook(id)])).toMatchObject({ processed: 1 });
    const inGrace = await row(plan.id);
    expect(inGrace.status).toBe('grace');
    // Ruling 6: grace counts from the period end (billing.grace_days, seeded 7).
    expect(inGrace.grace!.getTime()).toBe(plan.ends.getTime() + 7 * DAY);
    expect(await subEvents(plan.id)).toEqual(['grace_started']);
    expect((await money(user)).map((m) => m.status)).toEqual(['failed', 'failed', 'failed']);
    const grants = await liveGrants(plan.id);
    expect(grants.map((g) => g.ends.getTime())).toEqual([inGrace.grace!.getTime()]);

    const retry = charge(user);
    subscriptionOfCharge.set(retry, plan.provider);
    expect(await run([await webhook(retry)])).toMatchObject({ processed: 1 });
    const recovered = await row(plan.id);
    expect(recovered.status).toBe('active');
    expect(recovered.grace).toBeNull();
    expect(await subEvents(plan.id)).toEqual(['grace_started', 'recovered']);
    expect(await liveGrants(plan.id)).toHaveLength(1);
  });

  test('F7: no subscription named, the customer has one of ours active: renewed; two of ours: parked as ambiguous', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
    activeByEmail.set(emailOf(user), [plan.provider, '777']);
    const id = charge(user);
    expect(await run([await webhook(id)])).toMatchObject({ processed: 1 });
    expect(await subEvents(plan.id)).toEqual(['renewed']);

    const other = await member();
    const live = await webPlan(other, { ends: new Date(Date.now() - HOUR) });
    const old = await webPlan(other, { ends: new Date(Date.now() - 40 * DAY), status: 'lapsed' });
    activeByEmail.set(emailOf(other), [live.provider, old.provider]);
    const event = await webhook(charge(other));
    expect(await run([event])).toMatchObject({ processed: 0, failed: 1 });
    const parked = await eventRow(event);
    expect(parked.status).toBe('failed');
    expect(parked.log.at(-1)).toMatchObject({ error: 'renewal_ambiguous', permanent: true });
    expect(await subEvents(live.id)).toEqual([]);
    expect(await money(other)).toEqual([]);
  });

  test("F8: a charge on a subscription we stopped (an upgrade's old one) is kept for a refund; nothing granted", async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() + 20 * DAY) });
    const oldProvider = flwId();
    const [stop] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status)
      VALUES ('flutterwave', ${`stop:${oldProvider}`}, 'subscription.stop', true,
              ${JSON.stringify({ source: 'stop', data: { provider_subscription_id: oldProvider, member_id: user, customer_email: null } })}::jsonb,
              'processed')
      RETURNING id::text AS id`;
    events.push(stop!.id);
    const id = charge(user);
    subscriptionOfCharge.set(id, oldProvider);
    const event = await webhook(id);
    const outcome = await run([event]);
    expect({ outcome, log: (await eventRow(event)).log }).toMatchObject({
      outcome: { processed: 1 },
    });
    expect(await money(user)).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        failure: 'subscription_ended',
        pending: true,
        sub: null,
      }),
    ]);
    expect(await subEvents(plan.id)).toEqual([]);
    expect((await row(plan.id)).end.getTime()).toBe(plan.ends.getTime());
  });

  test('F9: a charge on a plan that is ending is kept for a refund and the subscription stopped again (ruling 3)', async () => {
    const user = await member();
    const plan = await webPlan(user, {
      ends: new Date(Date.now() - HOUR),
      ending: true,
      status: 'cancelled',
    });
    const id = charge(user);
    subscriptionOfCharge.set(id, plan.provider);
    expect(await run([await webhook(id)])).toMatchObject({ processed: 1 });
    expect(await money(user)).toEqual([
      expect.objectContaining({ failure: 'subscription_ended', pending: true, sub: plan.id }),
    ]);
    expect(await stops(plan.provider)).toHaveLength(1);
    expect(await subEvents(plan.id)).toEqual([]);
  });

  test("F10: an amount or currency that differs from the plan's price is held for an admin, not extended (ruling 4)", async () => {
    for (const extra of [{ amountUsdCents: premium.amount + 100 }, { currency: 'NGN' }]) {
      const user = await member();
      const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
      const id = charge(user, extra);
      subscriptionOfCharge.set(id, plan.provider);
      const event = await webhook(id);
      expect(await run([event])).toMatchObject({ failed: 1 });
      expect((await eventRow(event)).log.at(-1)).toMatchObject({
        error: 'renewal_mismatch',
        permanent: true,
      });
      expect(await money(user)).toEqual([
        expect.objectContaining({
          status: 'succeeded',
          failure: 'renewal_mismatch',
          pending: true,
        }),
      ]);
      expect((await row(plan.id)).end.getTime()).toBe(plan.ends.getTime());
    }
  });

  test('F11: a charge we cannot place is parked and alerted once, never dropped; a declined one is just processed', async () => {
    const stranger = crypto.randomUUID();
    const id = charge(stranger);
    const event = await webhook(id);
    expect(await run([event])).toMatchObject({ failed: 1 });
    expect((await eventRow(event)).log.at(-1)).toMatchObject({
      error: 'renewal_unmatched',
      permanent: true,
    });
    const declined = await webhook(charge(stranger, { status: 'failed' }));
    expect(await run([declined])).toMatchObject({ processed: 1 });
  });

  test('F14: a sandbox charge in production is refused; a charge still pending is retried later', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - HOUR) });
    const id = charge(user);
    subscriptionOfCharge.set(id, plan.provider);
    const event = await webhook(id);
    expect(await run([event], 'production')).toMatchObject({ failed: 1 });
    expect((await eventRow(event)).log.at(-1)).toMatchObject({
      error: 'payment_mismatch_environment',
      permanent: true,
    });
    const pending = charge(user, { status: 'pending' });
    subscriptionOfCharge.set(pending, plan.provider);
    const later = await webhook(pending);
    expect(await run([later])).toMatchObject({ failed: 1 });
    expect((await eventRow(later)).log.at(-1)!.permanent).toBeUndefined();
    expect(await money(user)).toEqual([]);
  });

  test('billing.renewal_watch: a charge it finds is handed to billing.sync; a cancelled plan with none starts grace; an active one waits', async () => {
    const watch = (users: string[]) =>
      runRenewalWatch({ database: worker, flutterwave, logger }, { onlyUsers: users });
    // Found: one charge we hold already, one we do not.
    const found = await member();
    const plan = await webPlan(found, { ends: new Date(Date.now() - 3 * HOUR) });
    const id = charge(found);
    subscriptionOfCharge.set(id, plan.provider);
    chargesByEmail.set(emailOf(found), [id]);
    // Missed: Flutterwave cancelled the subscription and charged nothing.
    const missed = await member();
    const gone = await webPlan(missed, { ends: new Date(Date.now() - 3 * HOUR) });
    cancelledByEmail.set(emailOf(missed), [gone.provider]);
    // Waiting: nothing charged, still active at Flutterwave (ruling 7).
    const waiting = await member();
    const due = await webPlan(waiting, { ends: new Date(Date.now() - 3 * HOUR) });
    // Not due yet: inside the two hours.
    const early = await member();
    await webPlan(early, { ends: new Date(Date.now() - HOUR) });

    expect(await watch([found, missed, waiting, early])).toEqual({
      checked: 3,
      found: 1,
      missed: 1,
      silent: 0,
      unconfirmed: 0,
      confirmed: 0,
      failed: 0,
    });
    // A second run writes nothing new.
    expect(await watch([found, missed, waiting, early])).toMatchObject({
      found: 0,
      missed: 0,
      silent: 0,
    });
    const handOffs = await owner<{ id: string; event_id: string }[]>`
      SELECT id::text AS id, event_id FROM webhook_events
       WHERE event_id IN (${`renewal-poll:${id}`}, ${`renewal-missed:${gone.id}:`} || (
               SELECT current_period_end::text FROM subscriptions WHERE id = ${gone.id}::uuid))`;
    expect(handOffs).toHaveLength(2);
    events.push(...handOffs.map((h) => h.id));
    expect(await run(handOffs.map((h) => h.id))).toMatchObject({ processed: 2, failed: 0 });
    expect(await subEvents(plan.id)).toEqual(['renewed']);
    expect((await row(gone.id)).status).toBe('grace');
    expect(await subEvents(gone.id)).toEqual(['grace_started']);
    expect((await row(due.id)).status).toBe('active');
    expect(await runRenewalWatch({ database: worker, flutterwave: null, logger })).toBe(
      'not_configured',
    );
  });

  /** The charge our checkout recorded on the row (made out to `email`), as billing.sync left it. */
  const firstCharge = async (user: string, rowId: string, email: string) => {
    const id = charge(user, { customerEmail: email });
    await owner`
      INSERT INTO transactions (user_id, subscription_id, product_id, price_id, provider,
                                provider_transaction_id, idempotency_key, kind, status,
                                amount_usd_cents, payment_method, environment, occurred_at)
      SELECT ${user}::uuid, ${rowId}::uuid, product_id, id, 'flutterwave', ${id},
             ${`flutterwave:fw.${crypto.randomUUID()}`}, 'purchase', 'succeeded', amount_usd_cents,
             'card', 'sandbox', now() - interval '30 days'
        FROM prices WHERE id = ${premium.id}::uuid`;
    return id;
  };
  const watchHandOffs = async (ids: string[]) => {
    const rows = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events
       WHERE event_id = ANY(${ids.map((id) => `renewal-poll:${id}`)}::text[])`;
    events.push(...rows.map((r) => r.id));
    return rows.map((r) => r.id);
  };

  test('billing.renewal_watch: a member who changed e-mail is found through the checkout address; another subscription under it is never applied to the row', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - 3 * HOUR) });
    const checkout = `old-${user}@example.invalid`;
    await firstCharge(user, plan.id, checkout);
    // The renewal Flutterwave made under the checkout address, and a charge of another
    // subscription made out to the same address (not ours).
    const renewal = charge(user, { customerEmail: checkout });
    subscriptionOfCharge.set(renewal, plan.provider);
    const foreign = charge(user, { customerEmail: checkout });
    subscriptionOfCharge.set(foreign, '880000001');
    chargesByEmail.set(checkout, [renewal, foreign]);
    // Nothing under the current address.
    expect(
      await runRenewalWatch({ database: worker, flutterwave, logger }, { onlyUsers: [user] }),
    ).toEqual({
      checked: 1,
      found: 2,
      missed: 0,
      silent: 0,
      unconfirmed: 0,
      confirmed: 0,
      failed: 0,
    });
    const handOffs = await watchHandOffs([renewal, foreign]);
    expect(handOffs).toHaveLength(2);
    // The coordinator's guard (b): both go through billing.sync's matching. The row is renewed once,
    // by its own charge; the other subscription's charge is parked, never applied here.
    expect(await run(handOffs)).toMatchObject({ processed: 1, failed: 1 });
    expect(await subEvents(plan.id)).toEqual(['renewed']);
    expect((await money(user)).filter((m) => m.kind === 'renewal')).toEqual([
      expect.objectContaining({ key: `flutterwave:charge:${renewal}`, sub: plan.id }),
    ]);
  });

  test('billing.renewal_watch: when the checkout address cannot be read, the current one is used and the row stays due (guard a)', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - 3 * HOUR) });
    const first = await firstCharge(user, plan.id, `old-${user}@example.invalid`);
    unreadable.add(first);
    // Nothing found this hour: no skip, no failure counted, and the row is still due next hour.
    const watch = () =>
      runRenewalWatch({ database: worker, flutterwave, logger }, { onlyUsers: [user] });
    expect(await watch()).toEqual({
      checked: 1,
      found: 0,
      missed: 0,
      silent: 0,
      unconfirmed: 0,
      confirmed: 0,
      failed: 0,
    });
    const renewal = charge(user);
    subscriptionOfCharge.set(renewal, plan.provider);
    chargesByEmail.set(emailOf(user), [renewal]);
    expect(await watch()).toEqual({
      checked: 1,
      found: 1,
      missed: 0,
      silent: 0,
      unconfirmed: 0,
      confirmed: 0,
      failed: 0,
    });
    expect(await run(await watchHandOffs([renewal]))).toMatchObject({ processed: 1 });
    expect(await subEvents(plan.id)).toEqual(['renewed']);
  });

  test('ruling 9: no charge by the period end and the buffer is grace; grace ends with a stop at Flutterwave and one alert', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - 25 * HOUR) });
    // Flutterwave shows nothing charged and the subscription active.
    expect(
      await runRenewalWatch({ database: worker, flutterwave, logger }, { onlyUsers: [user] }),
    ).toEqual({
      checked: 1,
      found: 0,
      missed: 0,
      silent: 1,
      unconfirmed: 0,
      confirmed: 0,
      failed: 0,
    });
    const [handOff] = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events WHERE event_id LIKE ${`renewal-missed:${plan.id}:%`}`;
    events.push(handOff!.id);
    expect(await run([handOff!.id])).toMatchObject({ processed: 1 });
    const inGrace = await row(plan.id);
    expect(inGrace.status).toBe('grace');
    expect(inGrace.grace!.getTime()).toBe(plan.ends.getTime() + 7 * DAY);
    // The member keeps access through grace.
    expect((await liveGrants(plan.id)).map((g) => g.ends.getTime())).toEqual([
      inGrace.grace!.getTime(),
    ]);
    // A second watch run writes nothing: the row has left the due list.
    expect(
      await runRenewalWatch({ database: worker, flutterwave, logger }, { onlyUsers: [user] }),
    ).toEqual({
      checked: 0,
      found: 0,
      missed: 0,
      silent: 0,
      unconfirmed: 0,
      confirmed: 0,
      failed: 0,
    });

    const alerts: JobFailure[] = [];
    const notifier: FailureNotifier = {
      jobFailed: (failure) => (alerts.push(failure), Promise.resolve({ notified: 1 })),
    };
    const grace = () =>
      runBillingGrace(
        {
          database: worker,
          logger,
          notify: () => Promise.resolve(),
          afterLapse: () => Promise.resolve(),
          now: () => new Date(inGrace.grace!.getTime() + HOUR),
          notifier,
        },
        { onlyUsers: [user] },
      );
    expect(await grace()).toMatchObject({ lapsed: 1 });
    expect((await row(plan.id)).status).toBe('lapsed');
    expect(await stops(plan.provider)).toHaveLength(1);
    expect(alerts).toEqual([
      { job: 'billing.renewal_watch', jobId: `renewal_silent:${plan.id}`, reason: 'item_stuck' },
    ]);
    expect(await grace()).toMatchObject({ lapsed: 0 });
    expect(alerts).toHaveLength(1);
  });

  test('ruling 9: a charge that comes late, during that grace, renews as normal', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - 25 * HOUR) });
    await runRenewalWatch({ database: worker, flutterwave, logger }, { onlyUsers: [user] });
    const [handOff] = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events WHERE event_id LIKE ${`renewal-missed:${plan.id}:%`}`;
    events.push(handOff!.id);
    await run([handOff!.id]);
    expect((await row(plan.id)).status).toBe('grace');
    const late = charge(user);
    subscriptionOfCharge.set(late, plan.provider);
    expect(await run([await webhook(late)])).toMatchObject({ processed: 1 });
    const after = await row(plan.id);
    expect(after.status).toBe('active');
    expect(after.grace).toBeNull();
    expect(await subEvents(plan.id)).toEqual(['grace_started', 'recovered']);
  });

  test('a checkout first payment the backstop finds first is applied by the checkout path once, never as a renewal (reviewer, #1239)', async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - 3 * HOUR) });
    const [badge] = await owner<{ id: string; amount: number }[]>`
      SELECT pr.id::text AS id, pr.amount_usd_cents::int AS amount
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'black_badge' AND pr.provider = 'flutterwave' AND pr.valid_to IS NULL
       ORDER BY pr.version DESC LIMIT 1`;
    const ref = `fw.${crypto.randomUUID()}`;
    // A Black Badge checkout, made out to the member: our reference and meta.
    const id = charge(user, {
      txRef: ref,
      amountUsdCents: badge!.amount,
      memberId: user,
      priceId: badge!.id,
    });
    activeByEmail.set(emailOf(user), [plan.provider]);
    chargesByEmail.set(emailOf(user), [id]);
    expect(
      await runRenewalWatch({ database: worker, flutterwave, logger }, { onlyUsers: [user] }),
    ).toMatchObject({ found: 1 });
    expect(await run(await watchHandOffs([id]))).toMatchObject({ processed: 1 });
    // The checkout's own hand-off comes after and adds nothing.
    const [verify] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`verify:${ref}`}, 'charge.completed', true,
              ${JSON.stringify({ source: 'verify', data: { tx_ref: ref } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(verify!.id);
    expect(await run([verify!.id])).toMatchObject({ processed: 1 });
    expect(await money(user)).toEqual([
      expect.objectContaining({ kind: 'purchase', key: `flutterwave:${ref}`, pending: true }),
    ]);
    expect(await subEvents(plan.id)).toEqual([]);
    expect((await row(plan.id)).end.getTime()).toBe(plan.ends.getTime());
  });

  // P-1313 (TRX-1087): when Flutterwave cannot be asked, the row still goes into grace past the
  // buffer (reviewer, #1239), as `renewal_unconfirmed`, and is held at its end until Flutterwave has
  // answered.
  const watchOnly = (users: string[]) =>
    runRenewalWatch({ database: worker, flutterwave, logger }, { onlyUsers: users });
  const handOffOf = async (eventId: string) => {
    const [handOff] = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_events WHERE event_id = ${eventId}`;
    events.push(handOff!.id);
    return handOff!.id;
  };
  const missedId = async (plan: string) => {
    const [r] = await owner<{ end: string }[]>`
      SELECT current_period_end::text AS end FROM subscriptions WHERE id = ${plan}::uuid`;
    return `renewal-missed:${plan}:${r!.end}`;
  };
  /** A web plan past the buffer that went into grace while Flutterwave could not be asked. */
  const unconfirmedPlan = async () => {
    const user = await member();
    const plan = await webPlan(user, { ends: new Date(Date.now() - 25 * HOUR) });
    down.add(emailOf(user));
    expect(await watchOnly([user])).toMatchObject({ unconfirmed: 1, silent: 0, failed: 1 });
    expect(await run([await handOffOf(await missedId(plan.id))])).toMatchObject({ processed: 1 });
    const inGrace = await row(plan.id);
    expect(inGrace.status).toBe('grace');
    expect(inGrace.grace!.getTime()).toBe(plan.ends.getTime() + 7 * DAY);
    const [started] = await owner<{ reason: string }[]>`
      SELECT details ->> 'reason' AS reason FROM subscription_events
       WHERE subscription_id = ${plan.id}::uuid AND event = 'grace_started'`;
    expect(started!.reason).toBe('renewal_unconfirmed');
    return { user, plan, graceEnds: inGrace.grace! };
  };
  const graceAt = (user: string, at: Date, alerts: JobFailure[]) =>
    runBillingGrace(
      {
        database: worker,
        logger,
        notify: () => Promise.resolve(),
        afterLapse: () => Promise.resolve(),
        now: () => at,
        notifier: { jobFailed: (f) => (alerts.push(f), Promise.resolve({ notified: 1 })) },
      },
      { onlyUsers: [user] },
    );

  test('P-1313: Flutterwave cannot be asked; inside the buffer the row stays due, past it grace starts as renewal_unconfirmed', async () => {
    const past = await member();
    const late = await webPlan(past, { ends: new Date(Date.now() - 25 * HOUR) });
    down.add(emailOf(past));
    const inside = await member();
    const early = await webPlan(inside, { ends: new Date(Date.now() - 3 * HOUR) });
    down.add(emailOf(inside));
    expect(await watchOnly([past, inside])).toEqual({
      checked: 2,
      found: 0,
      missed: 0,
      silent: 0,
      unconfirmed: 1,
      confirmed: 0,
      failed: 2,
    });
    expect(await run([await handOffOf(await missedId(late.id))])).toMatchObject({ processed: 1 });
    expect((await row(late.id)).status).toBe('grace');
    expect((await row(early.id)).status).toBe('active');
  });

  test('P-1313: an unconfirmed row is held at the end of grace (no lapse, no stop, one alert) until Flutterwave answers; then it ends as ruling 9 says', async () => {
    const { user, plan, graceEnds } = await unconfirmedPlan();
    const alerts: JobFailure[] = [];
    // Still unreachable: the watch asks again, and the row stays unconfirmed.
    expect(await watchOnly([user])).toEqual({
      checked: 1,
      found: 0,
      missed: 0,
      silent: 0,
      unconfirmed: 0,
      confirmed: 0,
      failed: 1,
    });
    const end = new Date(graceEnds.getTime() + HOUR);
    expect(await graceAt(user, end, alerts)).toEqual({
      reminded: 0,
      lapsed: 0,
      onHold: 0,
      held: 1,
    });
    expect((await row(plan.id)).status).toBe('grace');
    expect(await stops(plan.provider)).toHaveLength(0);
    expect(await subEvents(plan.id)).toEqual(['grace_started']);
    // Its grace grant has ended all the same.
    expect((await liveGrants(plan.id)).map((g) => g.ends.getTime())).toEqual([graceEnds.getTime()]);
    // A later hour raises the same alert (one admin notification, by its key).
    expect(await graceAt(user, new Date(end.getTime() + HOUR), alerts)).toMatchObject({ held: 1 });
    expect(new Set(alerts.map((a) => JSON.stringify(a)))).toEqual(
      new Set([
        JSON.stringify({
          job: 'billing.renewal_watch',
          jobId: `renewal_unconfirmed:${plan.id}`,
          reason: 'item_stuck',
        }),
      ]),
    );

    // An alert that cannot be raised is logged; the row is still held.
    const quiet = recordingLogger();
    expect(
      await runBillingGrace(
        {
          database: worker,
          logger: quiet,
          notify: () => Promise.resolve(),
          afterLapse: () => Promise.resolve(),
          now: () => new Date(end.getTime() + 90 * 60_000),
          notifier: { jobFailed: () => Promise.reject(new Error('down')) },
        },
        { onlyUsers: [user] },
      ),
    ).toMatchObject({ lapsed: 0, held: 1 });
    expect(quiet.lines).toContainEqual({
      level: 'warn',
      message: 'billing.grace could not raise a renewal alert',
      fields: { alert: 'renewal_unconfirmed', error: 'Error' },
    });

    // Flutterwave answers, with no charge: confirmed once, then the end of grace runs as ruling 9.
    down.delete(emailOf(user));
    expect(await watchOnly([user])).toMatchObject({ checked: 1, confirmed: 1, failed: 0 });
    // Asked again before billing.sync has applied it: the hand-off is written once.
    expect(await watchOnly([user])).toMatchObject({ checked: 1, confirmed: 0 });
    expect(await run([await handOffOf(`${await missedId(plan.id)}:confirmed`)])).toMatchObject({
      processed: 1,
    });
    expect(await subEvents(plan.id)).toEqual(['grace_started', 'billing_issue']);
    alerts.length = 0;
    expect(await graceAt(user, new Date(end.getTime() + 2 * HOUR), alerts)).toMatchObject({
      lapsed: 1,
      held: 0,
    });
    expect((await row(plan.id)).status).toBe('lapsed');
    expect(await stops(plan.provider)).toHaveLength(1);
    expect(alerts).toEqual([
      { job: 'billing.renewal_watch', jobId: `renewal_silent:${plan.id}`, reason: 'item_stuck' },
    ]);
  });

  test('P-1313: Flutterwave answers during grace; the grace then ends normally', async () => {
    const { user, plan, graceEnds } = await unconfirmedPlan();
    down.delete(emailOf(user));
    expect(await watchOnly([user])).toMatchObject({ confirmed: 1 });
    expect(await run([await handOffOf(`${await missedId(plan.id)}:confirmed`)])).toMatchObject({
      processed: 1,
    });
    // A repeated confirmation adds nothing.
    const [again] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`renewal-missed:${plan.id}:again`}, 'subscription.renewal_missed', true,
              ${JSON.stringify({ source: 'renewal_missed', data: { member_id: user, subscription_id: plan.id, period_end: plan.ends.toISOString(), reason: 'renewal_confirmed' } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(again!.id);
    expect(await run([again!.id])).toMatchObject({ processed: 1 });
    expect(await subEvents(plan.id)).toEqual(['grace_started', 'billing_issue']);
    const alerts: JobFailure[] = [];
    expect(await graceAt(user, new Date(graceEnds.getTime() + HOUR), alerts)).toEqual({
      reminded: 0,
      lapsed: 1,
      onHold: 0,
      held: 0,
    });
    expect(await stops(plan.provider)).toHaveLength(1);
    expect(alerts.map((a) => a.jobId)).toEqual([`renewal_silent:${plan.id}`]);
  });

  test('P-1313: a charge found late for a held row recovers it', async () => {
    const { user, plan, graceEnds } = await unconfirmedPlan();
    const alerts: JobFailure[] = [];
    expect(await graceAt(user, new Date(graceEnds.getTime() + HOUR), alerts)).toMatchObject({
      held: 1,
    });
    down.delete(emailOf(user));
    const late = charge(user);
    subscriptionOfCharge.set(late, plan.provider);
    chargesByEmail.set(emailOf(user), [late]);
    expect(await watchOnly([user])).toMatchObject({ checked: 1, found: 1, confirmed: 0 });
    expect(await run(await watchHandOffs([late]))).toMatchObject({ processed: 1 });
    const after = await row(plan.id);
    expect(after.status).toBe('active');
    expect(after.grace).toBeNull();
    expect(await subEvents(plan.id)).toEqual(['grace_started', 'recovered']);
    expect(await watchOnly([user])).toMatchObject({ checked: 0 });
  });

  test('P-1313: unconfirmed rows are asked in turn, longest unasked first, so rows that never get an answer cannot crowd out the rest (reviewer, #1258)', async () => {
    // One more unanswerable unconfirmed row than a batch holds, each with its grace hand-off.
    const count = RENEWAL_WATCH_BATCH + 1;
    const ids = Array.from({ length: count }, () => crypto.randomUUID());
    members.push(...ids);
    for (const id of ids) down.add(emailOf(id));
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      SELECT id, 'rnw-' || id || '@example.invalid', 'Test', 'active', 10
        FROM unnest(${ids}::uuid[]) AS id`;
    // Grace ends one minute apart, in the order of `ids`: the last ends latest.
    const subs = await owner<{ id: string; member: string; end: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 environment, status, current_period_start, current_period_end,
                                 grace_ends_at)
      SELECT m.id, 'premium', ${premium.id}, 'flutterwave', (900000000 + m.n)::text, 'sandbox',
             'grace', now() - interval '31 days' + m.n * interval '1 minute',
             now() - interval '1 day' + m.n * interval '1 minute',
             now() + interval '6 days' + m.n * interval '1 minute'
        FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS m(id, n)
      RETURNING id::text AS id, user_id::text AS member, current_period_end::text AS end`;
    await owner`
      INSERT INTO subscription_events (subscription_id, event, from_plan, occurred_at, details)
      SELECT id, 'grace_started', 'premium', now(), '{"store":"flutterwave","reason":"renewal_unconfirmed"}'::jsonb
        FROM unnest(${subs.map((sub) => sub.id)}::uuid[]) AS id`;
    const handOffs = await owner<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status)
      SELECT 'flutterwave', 'renewal-missed:' || s.id || ':' || s.current_period_end::text,
             'subscription.renewal_missed', true,
             jsonb_build_object('source', 'renewal_missed', 'data',
               jsonb_build_object('member_id', s.user_id, 'subscription_id', s.id,
                                  'period_end', s.current_period_end::text,
                                  'reason', 'renewal_unconfirmed')),
             'processed'
        FROM subscriptions s WHERE s.user_id = ANY(${ids}::uuid[])
      RETURNING id::text AS id`;
    events.push(...handOffs.map((h) => h.id));
    const last = subs.find((sub) => sub.member === ids.at(-1))!;
    const askedAt = async () =>
      new Map(
        (
          await owner<{ sub: string; asked: string | null }[]>`
            SELECT payload -> 'data' ->> 'subscription_id' AS sub, payload ->> 'asked_at' AS asked
              FROM webhook_events WHERE id = ANY(${handOffs.map((h) => h.id)}::uuid[])`
        ).map((r) => [r.sub, r.asked]),
      );

    // First run: a full batch, by grace end; the row whose grace ends latest waits.
    expect(await watchOnly(ids)).toMatchObject({
      checked: RENEWAL_WATCH_BATCH,
      failed: RENEWAL_WATCH_BATCH,
    });
    let asked = await askedAt();
    expect([...asked.values()].filter(Boolean)).toHaveLength(RENEWAL_WATCH_BATCH);
    expect(asked.get(last.id)).toBeNull();

    // Next run: never asked comes first, so it is asked now.
    expect(await watchOnly(ids)).toMatchObject({ checked: RENEWAL_WATCH_BATCH });
    asked = await askedAt();
    expect(asked.get(last.id)).not.toBeNull();
    expect([...asked.values()].filter(Boolean)).toHaveLength(count);
    // It is not asked on a later run before every row asked earlier has had its turn again: the
    // third run asks the 100 rows longest unasked, which leaves out the one asked in the second.
    const second = asked.get(last.id);
    await watchOnly(ids);
    expect((await askedAt()).get(last.id)).toBe(second);
  });
});

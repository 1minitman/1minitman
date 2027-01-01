import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type {
  ProviderSubscriber,
  ProviderSubscription,
  RevenueCatClient,
} from '@1minitman/billing';
import { RevenueCatQueryError, RevenueCatUnavailableError } from '@1minitman/billing';
import { REFUND_BEFORE_CHARGE, syncRevenueCatEvents } from './revenuecat-sync';
import { retryFailedWebhooks } from './webhooks-retry';
import type { FailureNotifier, JobFailure } from '../platform/failure-notifier';
import {
  createBillingSync,
  revenueCatFromProcess,
  signalRedisFromProcess,
} from '../jobs/billing-sync';
import { eventLockForTests } from './event-lock-test-support';

const eventLock = eventLockForTests();

// MOD-10-API-03 (P-0508; rules 1, 3, 4, 7, 9, 13; TRX-296; GAP-MOD10-26..29) on PostgreSQL with
// 0115's grant functions: each RevenueCat event, re-read from a mocked RevenueCat, applied once.
// Store product ids are the seeded `TBD:` placeholders (GAP-MOD10-12). Every event a test stores
// is named to `onlyEvents`, so other suites' rows are never touched.

const PREMIUM = 'TBD:premium_monthly:app_store';
const GOLD = 'TBD:gold_monthly:app_store';
const BADGE = 'TBD:black_badge:app_store';
// The story's calendar, moved with the clock (P-1389): written on 14 Dec 2026 at noon, its dates are
// kept as offsets from that noon and replayed from the current hour, so a period that was meant to be
// running is still running, whatever the date. A fixed 1 Jan 2027 period end made every purchase
// here expired on that day.
const WRITTEN_AT = Date.parse('2026-12-14T12:00:00Z');
const NOW = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
/** `iso` of the story's calendar, at the same distance from now as it was from WRITTEN_AT. */
const at = (iso: string) => new Date(Date.parse(iso) - WRITTEN_AT + NOW.getTime()).toISOString();

describe.skipIf(!databaseTestsReady || !migrationUrl)('billing.sync for RevenueCat', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const documents: string[] = [];
  const events: string[] = [];
  const notified: string[] = [];
  /** What the mocked RevenueCat answers, by app user. */
  const provider = new Map<string, ProviderSubscriber>();
  const revenueCat: RevenueCatClient = {
    subscriber: (id) => Promise.resolve(provider.get(id) ?? null),
  };
  const logger = recordingLogger();

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await eventLock.close();
    if (members.length > 0) {
      const ids = members;
      await owner`DELETE FROM refunds WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
      // P-0535's evidence: consent_records is append-only, cleared as preferences' test does.
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${ids}::uuid[])`;
      });
      if (documents.length > 0)
        await owner`DELETE FROM legal_documents WHERE id = ANY(${documents}::uuid[])`;
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                    (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM billing_customers WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    if (events.length > 0) {
      await owner`DELETE FROM webhook_events WHERE id = ANY(${events}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`rcs-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    // Rule 6: Premium and Gold need a verified member, so each one holds the Black Badge.
    await setMemberRoleForTest(id, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    return id;
  };
  let n = 0;
  /** A verified, stored RevenueCat event (the intake's work), still `received`. */
  const stored = async (event: Record<string, unknown>) => {
    n += 1;
    const eventId = `rcs-${crypto.randomUUID()}-${n}`;
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('revenuecat', ${eventId}, ${String(event.type)}, true,
              ${JSON.stringify({ api_version: '1.0', event: { id: eventId, store: 'APP_STORE', ...event } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(row!.id);
    return row!.id;
  };
  const sub = (extra: Partial<ProviderSubscription> = {}): ProviderSubscription => ({
    purchasedAt: at('2026-12-01T00:00:00Z'),
    expiresAt: at('2027-01-01T00:00:00Z'),
    periodType: 'normal',
    store: 'app_store',
    sandbox: true,
    unsubscribedAt: null,
    billingIssueAt: null,
    gracePeriodExpiresAt: null,
    refundedAt: null,
    ...extra,
  });
  const run = (
    ids: string[],
    client: RevenueCatClient = revenueCat,
    deployment: 'sandbox' | 'production' = 'sandbox',
  ) =>
    syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat: client,
        deployment,
        logger,
        notify: (m) => {
          notified.push(m);
          return Promise.resolve();
        },
      },
      { onlyEvents: ids, now: () => NOW },
    );
  const eventRow = async (id: string) =>
    (
      await worker.sql<
        { status: string; attempts: number; log: { at?: string; error: string }[] }[]
      >`
        SELECT status, attempts, attempt_log AS log FROM webhook_events WHERE id = ${id}::uuid`
    )[0]!;
  const state = async (user: string) => {
    const [s] = await worker.sql<
      { id: string; status: string; plan: string; grace: string | null; scheduled: string | null }[]
    >`SELECT id::text AS id, status::text AS status, plan_code::text AS plan,
             grace_ends_at::text AS grace, scheduled_plan_code::text AS scheduled
        FROM subscriptions WHERE user_id = ${user}::uuid`;
    const grants = await worker.sql<{ plan: string; source: string; live: boolean }[]>`
      SELECT plan_code::text AS plan, source::text AS source, revoked_at IS NULL AS live
        FROM entitlement_grants
       WHERE user_id = ${user}::uuid AND source <> 'badge' ORDER BY created_at, id`;
    const [u] = await worker.sql<{ role: string; plan: string }[]>`
      SELECT role::text AS role, plan::text AS plan FROM users WHERE id = ${user}::uuid`;
    const moneys = await worker.sql<{ kind: string; status: string; cents: number; env: string }[]>`
      SELECT kind::text AS kind, status::text AS status, amount_usd_cents::int AS cents,
             environment AS env
        FROM transactions WHERE user_id = ${user}::uuid ORDER BY occurred_at, id`;
    const history = await worker.sql<{ event: string }[]>`
      SELECT e.event::text AS event FROM subscription_events e
        JOIN subscriptions s ON s.id = e.subscription_id
       WHERE s.user_id = ${user}::uuid ORDER BY e.id`;
    return {
      sub: s ?? null,
      grants: grants.map((g) => ({ ...g })),
      plan: u!.plan,
      role: u!.role,
      money: moneys.map((m) => ({ ...m })),
      history: history.map((h) => h.event),
    };
  };

  test('P-1036: in production a sandbox purchase is recorded and grants nothing; a store purchase grants', async () => {
    const tester = await member();
    provider.set(tester, { subscriptions: { [PREMIUM]: sub({ sandbox: true }) }, purchases: {} });
    const testFlight = await stored({
      type: 'INITIAL_PURCHASE',
      app_user_id: tester,
      product_id: PREMIUM,
      transaction_id: `tx-${tester}-1`,
      original_transaction_id: `otx-${tester}`,
    });
    expect(await run([testFlight], revenueCat, 'production')).toMatchObject({ processed: 1 });
    const recorded = await state(tester);
    expect(recorded.sub).toMatchObject({ status: 'active', plan: 'premium' });
    expect(recorded.grants).toEqual([]);
    expect(recorded.plan).toBe('free');
    const buyer = await member();
    provider.set(buyer, { subscriptions: { [PREMIUM]: sub({ sandbox: false }) }, purchases: {} });
    const bought = await stored({
      type: 'INITIAL_PURCHASE',
      app_user_id: buyer,
      product_id: PREMIUM,
      transaction_id: `tx-${buyer}-1`,
      original_transaction_id: `otx-${buyer}`,
    });
    expect(await run([bought], revenueCat, 'production')).toMatchObject({ processed: 1 });
    expect((await state(buyer)).grants).toEqual([
      { plan: 'premium', source: 'subscription', live: true },
    ]);
  });

  test('P-1036: a signed vendor body naming a hand-off as its source is refused for good', async () => {
    const user = await member();
    const forged = await stored({ type: 'RENEWAL', app_user_id: user, product_id: PREMIUM });
    await worker.sql`
      UPDATE webhook_events SET payload = payload || '{"source": "trial_start"}'::jsonb
       WHERE id = ${forged}::uuid`;
    expect(await run([forged])).toMatchObject({ processed: 0, failed: 1 });
    expect(await eventRow(forged)).toMatchObject({ status: 'failed' });
    expect((await eventRow(forged)).log.at(-1)).toMatchObject({ error: 'forged_source' });
    expect((await state(user)).grants).toEqual([]);
  });

  test('rule 3: a purchase is applied once, after the re-query; a replay changes nothing', async () => {
    const user = await member();
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const purchase = {
      type: 'INITIAL_PURCHASE',
      app_user_id: user,
      product_id: PREMIUM,
      transaction_id: `tx-${user}-1`,
      original_transaction_id: `otx-${user}`,
    };
    const first = await stored(purchase);
    expect(await run([first])).toEqual({ processed: 1, failed: 0, waiting: false });
    expect(notified).toContain(user);
    const after = await state(user);
    expect(after.sub).toMatchObject({ status: 'active', plan: 'premium' });
    expect(after.grants).toEqual([{ plan: 'premium', source: 'subscription', live: true }]);
    expect(after.plan).toBe('premium');
    expect(after.money).toEqual([
      { kind: 'purchase', status: 'succeeded', cents: 250, env: 'sandbox' },
    ]);
    expect(after.history).toEqual(['created']);
    expect((await eventRow(first)).status).toBe('processed');
    // The same event again (a replay the intake would refuse) and a second run: nothing new.
    expect(await run([first])).toEqual({ processed: 0, failed: 0, waiting: false });
    const again = await stored(purchase);
    expect(await run([again])).toEqual({ processed: 1, failed: 0, waiting: false });
    const twice = await state(user);
    expect(twice.money).toHaveLength(1);
    expect(twice.grants).toEqual([{ plan: 'premium', source: 'subscription', live: true }]);
  });

  test('trial, conversion, billing issue with grace, then expiry revokes', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, {
      subscriptions: {
        [PREMIUM]: sub({ periodType: 'trial', expiresAt: at('2026-12-17T00:00:00Z') }),
      },
      purchases: {},
    });
    await run([await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `t0-${user}` })]);
    let now = await state(user);
    expect(now.sub).toMatchObject({ status: 'trialing' });
    expect(now.grants).toEqual([{ plan: 'premium', source: 'trial', live: true }]);
    expect(now.money).toEqual([]);

    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored({ type: 'RENEWAL', ...base, transaction_id: `t1-${user}` })]);
    now = await state(user);
    expect(now.sub).toMatchObject({ status: 'active' });
    expect(now.money.map((m) => m.kind)).toEqual(['trial_conversion']);

    // Rule 9: a billing issue keeps access through the grace period.
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ billingIssueAt: at('2026-12-13T00:00:00Z') }) },
      purchases: {},
    });
    await run([await stored({ type: 'BILLING_ISSUE', ...base })]);
    now = await state(user);
    expect(now.sub?.status).toBe('grace');
    expect(now.sub?.grace).not.toBeNull();
    expect(now.plan).toBe('premium');

    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ expiresAt: at('2026-12-10T00:00:00Z') }) },
      purchases: {},
    });
    await run([await stored({ type: 'EXPIRATION', ...base })]);
    now = await state(user);
    expect(now.sub?.status).toBe('lapsed');
    expect(now.grants.every((g) => !g.live)).toBe(true);
    expect(now.plan).toBe('free');
    expect(now.history).toEqual(['trial_started', 'trial_converted', 'grace_started', 'lapsed']);
  });

  test('review hold: a billing issue after expiry keeps access through grace (rule 9)', async () => {
    const user = await member();
    const real = Date.now();
    const at = (days: number) => new Date(real + days * 86_400_000).toISOString();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    // Bought a month ago; the period ended yesterday. The grant ends at that expiry.
    const period = { purchasedAt: at(-31), expiresAt: at(-1) };
    provider.set(user, { subscriptions: { [PREMIUM]: sub(period) }, purchases: {} });
    const bought = await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `g-${user}` });
    await syncRevenueCatEvents(
      { database: worker, eventLock, revenueCat, logger, notify: () => Promise.resolve() },
      { onlyEvents: [bought], now: () => new Date(real - 2 * 86_400_000) },
    );
    // Now the store reports a billing issue with grace for six more days: same purchase date.
    provider.set(user, {
      subscriptions: {
        [PREMIUM]: sub({ ...period, billingIssueAt: at(-1), gracePeriodExpiresAt: at(6) }),
      },
      purchases: {},
    });
    const historyOf = async () =>
      (
        await worker.sql<{ step: string }[]>`
          SELECT coalesce(from_plan::text, '-') || '>' || to_plan::text AS step FROM role_history
           WHERE user_id = ${user}::uuid ORDER BY id`
      ).map((r) => r.step);
    const before = await historyOf();
    const issue = await stored({ type: 'BILLING_ISSUE', ...base });
    await syncRevenueCatEvents(
      { database: worker, eventLock, revenueCat, logger, notify: () => Promise.resolve() },
      { onlyEvents: [issue], now: () => new Date(real) },
    );
    const now = await state(user);
    expect(now.sub?.status).toBe('grace');
    expect(now.plan).toBe('premium');
    expect(now.grants.filter((g) => g.live)).toEqual([
      { plan: 'premium', source: 'subscription', live: true },
    ]);
    // The period had already ended (the grant lapsed by the database clock), so grace restores
    // Premium in one step; the replacement is written before the stale grant is revoked, so no
    // Premium, Free, Premium churn is ever written.
    expect(await historyOf()).toEqual([...before, 'free>premium']);
  });

  test('rule 7: an upgrade applies at once; a downgrade waits for period end', async () => {
    const user = await member();
    const base = { app_user_id: user, original_transaction_id: `otx-${user}` };
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([
      await stored({
        type: 'INITIAL_PURCHASE',
        ...base,
        product_id: PREMIUM,
        transaction_id: `a-${user}`,
      }),
    ]);
    provider.set(user, { subscriptions: { [GOLD]: sub() }, purchases: {} });
    await run([
      await stored({
        type: 'PRODUCT_CHANGE',
        ...base,
        product_id: PREMIUM,
        new_product_id: GOLD,
        transaction_id: `b-${user}`,
      }),
    ]);
    let now = await state(user);
    expect(now.sub?.plan).toBe('gold');
    expect(now.grants.filter((g) => g.live)).toEqual([
      { plan: 'gold', source: 'subscription', live: true },
    ]);
    expect(now.money.map((m) => m.kind)).toEqual(['purchase', 'upgrade']);
    const steps = (
      await worker.sql<{ step: string }[]>`
        SELECT coalesce(from_plan::text, '-') || '>' || to_plan::text AS step FROM role_history
         WHERE user_id = ${user}::uuid ORDER BY id`
    ).map((r) => r.step);
    // Premium to Gold directly: the new grant first, the old one revoked after.
    expect(steps.slice(-2)).toEqual(['free>premium', 'premium>gold']);
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([
      await stored({ type: 'PRODUCT_CHANGE', ...base, product_id: GOLD, new_product_id: PREMIUM }),
    ]);
    now = await state(user);
    expect(now.sub).toMatchObject({ plan: 'gold', scheduled: 'premium' });
    expect(now.plan).toBe('gold');
  });

  test('rule 13: a store refund is mirrored as a system refund and revokes access', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `r-${user}` })]);
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ refundedAt: at('2026-12-13T00:00:00Z') }) },
      purchases: {},
    });
    const refund = await stored({ type: 'REFUND', ...base, transaction_id: `r-${user}` });
    expect(await run([refund])).toMatchObject({ processed: 1 });
    const now = await state(user);
    expect(now.sub?.status).toBe('refunded');
    expect(now.money).toEqual([
      { kind: 'purchase', status: 'refunded', cents: 250, env: 'sandbox' },
    ]);
    expect(now.grants.every((g) => !g.live)).toBe(true);
    const [row] = await worker.sql`
      SELECT reason::text AS reason, status, initiated_by::text AS by, access_action
        FROM refunds WHERE provider_refund_id = ${`revenuecat:${refund}`}`;
    expect({ ...row }).toEqual({
      reason: 'store_refund',
      status: 'succeeded',
      by: 'system',
      access_action: 'revoke_now',
    });
  });

  test('P-0519: a guided App Store request is settled by the store refund, never doubled', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otg-${user}` };
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `g-${user}` })]);
    const [paid] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM transactions WHERE user_id = ${user}::uuid`;
    // The system asked for it (a badge not approved, P-0522); Apple is to refund it.
    await worker.sql`
      INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by,
                           idempotency_key, access_action, store_guided)
      VALUES (${paid!.id}::uuid, 250, 'service_issue', 'pending', 'system', ${`guided-${user}`},
              'revoke_now', true)`;
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ refundedAt: at('2026-12-13T00:00:00Z') }) },
      purchases: {},
    });
    const refund = await stored({ type: 'REFUND', ...base, transaction_id: `g-${user}` });
    expect(await run([refund])).toMatchObject({ processed: 1 });
    const rows = await worker.sql`
      SELECT status, store_guided AS guided, provider_refund_id AS ref, completed_at IS NOT NULL AS done
        FROM refunds WHERE transaction_id = ${paid!.id}::uuid`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { status: 'succeeded', guided: true, ref: `revenuecat:${refund}`, done: true },
    ]);
    expect((await state(user)).money[0]?.status).toBe('refunded');
  });

  /** P-1305: a member who never verified (no Black Badge). */
  const unverified = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`rcs-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    return id;
  };
  /** P-1305: each event of the member's subscriptions with its review flag, oldest first. */
  const reviewFlags = async (user: string) =>
    (
      await worker.sql<{ event: string; flag: string | null }[]>`
        SELECT e.event::text AS event, e.details ->> 'review_flag' AS flag
          FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id
         WHERE s.user_id = ${user}::uuid ORDER BY e.id`
    ).map((r) => ({ ...r }));

  test('P-1305 (GAP-MOD10-101): a store Premium purchase by an unverified member is granted and its purchase flagged; its renewal is not flagged again', async () => {
    const user = await unverified();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    expect(
      await run([
        await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `p1-${user}` }),
      ]),
    ).toMatchObject({ processed: 1, failed: 0 });
    const after = await state(user);
    // Honoured: the store has taken the money, so the grant is written as for anyone.
    expect(after.sub).toMatchObject({ status: 'active', plan: 'premium' });
    expect(after.grants).toEqual([{ plan: 'premium', source: 'subscription', live: true }]);
    expect(after.money.map((m) => m.kind)).toEqual(['purchase']);
    expect(await reviewFlags(user)).toEqual([{ event: 'created', flag: 'verification_required' }]);
    await run([await stored({ type: 'RENEWAL', ...base, transaction_id: `p2-${user}` })]);
    expect(await reviewFlags(user)).toEqual([
      { event: 'created', flag: 'verification_required' },
      { event: 'renewed', flag: null },
    ]);
  });

  test('P-1305: a verified member’s store purchase is not flagged; nor is an unverified member’s Black Badge', async () => {
    const verified = await member();
    provider.set(verified, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([
      await stored({
        type: 'INITIAL_PURCHASE',
        app_user_id: verified,
        product_id: PREMIUM,
        transaction_id: `v1-${verified}`,
        original_transaction_id: `otx-${verified}`,
      }),
    ]);
    expect(await reviewFlags(verified)).toEqual([{ event: 'created', flag: null }]);
    const badgeBuyer = await unverified();
    provider.set(badgeBuyer, {
      subscriptions: {},
      purchases: {
        [BADGE]: [
          {
            storeTransactionId: `bb-${badgeBuyer}`,
            purchasedAt: at('2026-12-14T10:00:00Z'),
            store: 'app_store',
            sandbox: true,
          },
        ],
      },
    });
    expect(
      await run([
        await stored({
          type: 'NON_RENEWING_PURCHASE',
          app_user_id: badgeBuyer,
          product_id: BADGE,
          transaction_id: `bb-${badgeBuyer}`,
        }),
      ]),
    ).toMatchObject({ processed: 1 });
    const [flagged] = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM subscription_events e
        JOIN subscriptions s ON s.id = e.subscription_id
       WHERE s.user_id = ${badgeBuyer}::uuid AND e.details ? 'review_flag'`;
    expect(flagged!.n).toBe(0);
  });

  test('GAP-MOD10-29: a store Black Badge is recorded and marked to fulfil; nothing is granted', async () => {
    const user = await member();
    provider.set(user, {
      subscriptions: {},
      purchases: {
        [BADGE]: [
          {
            storeTransactionId: `bb-${user}`,
            purchasedAt: at('2026-12-14T10:00:00Z'),
            store: 'app_store',
            sandbox: true,
          },
        ],
      },
    });
    const id = await stored({
      type: 'NON_RENEWING_PURCHASE',
      app_user_id: user,
      product_id: BADGE,
      transaction_id: `bb-${user}`,
    });
    expect(await run([id])).toMatchObject({ processed: 1 });
    const [tx] = await worker.sql`
      SELECT kind::text AS kind, amount_usd_cents::int AS cents,
             fulfilment_pending_at IS NOT NULL AS pending, subscription_id
        FROM transactions WHERE user_id = ${user}::uuid`;
    expect({ ...tx }).toEqual({
      kind: 'purchase',
      cents: 100,
      pending: true,
      subscription_id: null,
    });
    expect((await state(user)).grants).toEqual([]);
  });

  test('P-0535: a store purchase records the terms accepted; no device, country or 3-DS comes with it', async () => {
    const terms = async (user: string, at: string) => {
      const [doc] = await owner<{ id: string }[]>`
        INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md)
        VALUES ('terms', ${`7.${Math.floor(Math.random() * 1e6)}`}, 'en', 'Terms', 'Short', 'Body')
        RETURNING id::text AS id`;
      documents.push(doc!.id);
      await owner`
        INSERT INTO consent_records (user_id, kind, action, document_id, version, screen_code, created_at)
        VALUES (${user}::uuid, 'terms', 'granted', ${doc!.id}::uuid, '1.0', 'B1', ${at})`;
      return doc!.id;
    };
    const evidence = async (user: string) =>
      (
        await worker.sql<{ kind: string; terms: string | null; rest: boolean }[]>`
          SELECT kind::text AS kind, terms_document_id::text AS terms,
                 (device_id IS NULL AND ip_country IS NULL AND three_ds_result IS NULL
                  AND refund_policy_document_id IS NULL) AS rest
            FROM transactions WHERE user_id = ${user}::uuid ORDER BY created_at, id`
      ).map((r) => ({ ...r }));

    // A subscription bought now: the terms accepted before it.
    const subscriber = await member();
    const accepted = await terms(subscriber, at('2026-12-01T00:00:00Z'));
    provider.set(subscriber, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([
      await stored({
        type: 'INITIAL_PURCHASE',
        app_user_id: subscriber,
        product_id: PREMIUM,
        transaction_id: `ev-${subscriber}`,
        original_transaction_id: `oev-${subscriber}`,
      }),
    ]);
    expect(await evidence(subscriber)).toEqual([{ kind: 'purchase', terms: accepted, rest: true }]);

    // A Black Badge bought on 14 Dec: the terms of 1 Dec, not those of 20 Dec.
    const buyer = await member();
    const before = await terms(buyer, at('2026-12-01T00:00:00Z'));
    await terms(buyer, at('2026-12-20T00:00:00Z'));
    provider.set(buyer, {
      subscriptions: {},
      purchases: {
        [BADGE]: [
          {
            storeTransactionId: `evb-${buyer}`,
            purchasedAt: at('2026-12-14T10:00:00Z'),
            store: 'app_store',
            sandbox: true,
          },
        ],
      },
    });
    await run([
      await stored({
        type: 'NON_RENEWING_PURCHASE',
        app_user_id: buyer,
        product_id: BADGE,
        transaction_id: `evb-${buyer}`,
      }),
    ]);
    expect(await evidence(buyer)).toEqual([{ kind: 'purchase', terms: before, rest: true }]);
  });

  test('only events whose signature was valid are claimed', async () => {
    const user = await member();
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const id = await stored({
      type: 'INITIAL_PURCHASE',
      app_user_id: user,
      product_id: PREMIUM,
      transaction_id: `sv-${user}`,
      original_transaction_id: `osv-${user}`,
    });
    await worker.sql`UPDATE webhook_events SET signature_valid = false WHERE id = ${id}::uuid`;
    expect(await run([id])).toEqual({ processed: 0, failed: 0, waiting: false });
    expect(await eventRow(id)).toMatchObject({ status: 'received', attempts: 0 });
    expect((await state(user)).grants).toEqual([]);
  });

  test('a subscription stored for one member never moves to another (member_mismatch)', async () => {
    const a = await member();
    const b = await member();
    const shared = `oshared-${a}`;
    provider.set(a, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    provider.set(b, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([
      await stored({
        type: 'INITIAL_PURCHASE',
        app_user_id: a,
        product_id: PREMIUM,
        transaction_id: `m1-${a}`,
        original_transaction_id: shared,
      }),
    ]);
    const other = await stored({
      type: 'RENEWAL',
      app_user_id: b,
      product_id: PREMIUM,
      transaction_id: `m2-${a}`,
      original_transaction_id: shared,
    });
    expect(await run([other])).toMatchObject({ failed: 1 });
    expect((await eventRow(other)).log.at(-1)?.error).toBe('member_mismatch');
    expect((await state(b)).grants).toEqual([]);
  });

  test('a non-renewing purchase must be the one-off product and in the provider record', async () => {
    const user = await member();
    provider.set(user, {
      subscriptions: {},
      purchases: {
        [PREMIUM]: [
          {
            storeTransactionId: `nr-${user}`,
            purchasedAt: at('2026-12-14T10:00:00Z'),
            store: 'app_store',
            sandbox: true,
          },
        ],
        [BADGE]: [
          {
            storeTransactionId: `other-${user}`,
            purchasedAt: at('2026-12-14T10:00:00Z'),
            store: 'app_store',
            sandbox: true,
          },
        ],
      },
    });
    const notOneOff = await stored({
      type: 'NON_RENEWING_PURCHASE',
      app_user_id: user,
      product_id: PREMIUM,
      transaction_id: `nr-${user}`,
    });
    const missing = await stored({
      type: 'NON_RENEWING_PURCHASE',
      app_user_id: user,
      product_id: BADGE,
      transaction_id: `absent-${user}`,
    });
    for (const [id, code] of [
      [notOneOff, 'not_a_one_off_product'],
      [missing, 'not_in_provider_state'],
    ] as const) {
      expect(await run([id])).toMatchObject({ failed: 1 });
      expect((await eventRow(id)).log.at(-1)?.error).toBe(code);
    }
    const [count] = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM transactions WHERE user_id = ${user}::uuid`;
    expect(count?.n).toBe(0);
  });

  test('refusals fail the event for an admin: transfer, unknown or deleted member, product, state', async () => {
    const user = await member();
    const gone = await member();
    await worker.sql`UPDATE users SET deleted_at = now(), status = 'deleted' WHERE id = ${gone}::uuid`;
    provider.set(user, { subscriptions: {}, purchases: {} });
    const cases: [Record<string, unknown>, string][] = [
      [{ type: 'TRANSFER', app_user_id: user }, 'transfer_needs_admin'],
      [
        { type: 'RENEWAL', app_user_id: crypto.randomUUID(), product_id: PREMIUM },
        'unknown_member',
      ],
      [{ type: 'RENEWAL', app_user_id: gone, product_id: PREMIUM }, 'unknown_member'],
      [{ type: 'RENEWAL', app_user_id: 'not-a-uuid', product_id: PREMIUM }, 'unknown_member'],
      [
        { type: 'RENEWAL', app_user_id: user, product_id: PREMIUM, original_transaction_id: 'o' },
        'not_in_provider_state',
      ],
      [
        { type: 'RENEWAL', app_user_id: user, product_id: PREMIUM, store: 'STRIPE' },
        'unsupported_store',
      ],
    ];
    for (const [event, code] of cases) {
      const id = await stored(event);
      expect(await run([id])).toEqual({ processed: 0, failed: 1, waiting: false });
      const row = await eventRow(id);
      expect({ status: row.status, attempts: row.attempts, error: row.log.at(-1)?.error }).toEqual({
        status: 'failed',
        attempts: 1,
        error: code,
      });
      // D6 (P-0521): a refusal never succeeds on a retry, so webhooks.retry leaves it to an admin.
      expect((row.log.at(-1) as { permanent?: boolean }).permanent).toBe(true);
    }
    // The log names the code, never the payload.
    expect(JSON.stringify(logger.lines)).not.toContain(user);
  });

  test('D6: a provider error fails the event for a retry, with no permanent mark', async () => {
    const user = await member();
    const id = await stored({ type: 'INITIAL_PURCHASE', app_user_id: user, product_id: PREMIUM });
    const down: RevenueCatClient = {
      subscriber: () => Promise.reject(new RevenueCatQueryError(503)),
    };
    expect(await run([id], down)).toEqual({ processed: 0, failed: 1, waiting: false });
    const last = (await eventRow(id)).log.at(-1) as Record<string, unknown>;
    expect(last.error).toBe('RevenueCatQueryError');
    expect('permanent' in last).toBe(false);
  });

  test('without the secret key every event waits as received; nothing is granted', async () => {
    const user = await member();
    const id = await stored({ type: 'INITIAL_PURCHASE', app_user_id: user, product_id: PREMIUM });
    const off: RevenueCatClient = {
      subscriber: () => Promise.reject(new RevenueCatUnavailableError('unset')),
    };
    expect(await run([id], off)).toEqual({ processed: 0, failed: 0, waiting: true });
    expect(await eventRow(id)).toMatchObject({ status: 'received', attempts: 0 });
    expect((await state(user)).grants).toEqual([]);
  });

  /** `webhooks.retry` for these events, at a time past any backoff (or at `at`). */
  const alerts: JobFailure[] = [];
  const notifier: FailureNotifier = {
    jobFailed: (failure) => (alerts.push(failure), Promise.resolve({ notified: 1 })),
  };
  const retry = (ids: string[], at = new Date(Date.now() + 30 * 86_400_000)) =>
    retryFailedWebhooks({ database: worker, notifier }, { onlyEvents: ids, now: () => at });

  test('P-1039 L5: a refund before its charge is kept, and applies once the charge is recorded', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    // The store already says refunded: access follows it at once.
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ refundedAt: at('2026-12-13T00:00:00Z') }) },
      purchases: {},
    });
    const refund = await stored({ type: 'REFUND', ...base, transaction_id: `rb-${user}` });
    expect(await run([refund])).toEqual({ processed: 0, failed: 1, waiting: false });
    const kept = await eventRow(refund);
    expect({ status: kept.status, attempts: kept.attempts }).toEqual({
      status: 'failed',
      attempts: 1,
    });
    // Kept for webhooks.retry: no permanent mark.
    expect(kept.log.at(-1)).toEqual({ at: expect.any(String), error: REFUND_BEFORE_CHARGE });
    let now = await state(user);
    expect(now.sub?.status).toBe('refunded');
    expect(now.money).toEqual([]);
    expect(notified).toContain(user);

    // The charge arrives and is recorded as paid.
    const charge = await stored({
      type: 'INITIAL_PURCHASE',
      ...base,
      transaction_id: `rb-${user}`,
    });
    expect(await run([charge])).toMatchObject({ processed: 1 });
    expect((await state(user)).money).toEqual([
      { kind: 'purchase', status: 'succeeded', cents: 250, env: 'sandbox' },
    ]);

    // webhooks.retry puts the refund back; this time it applies.
    expect(await retry([refund])).toMatchObject({ requeued: 1, exhausted: 0 });
    expect(await run([refund])).toEqual({ processed: 1, failed: 0, waiting: false });
    now = await state(user);
    expect(now.money).toEqual([
      { kind: 'purchase', status: 'refunded', cents: 250, env: 'sandbox' },
    ]);
    expect(now.grants.every((g) => !g.live)).toBe(true);
    expect((await eventRow(refund)).status).toBe('processed');
    const [row] = await worker.sql`
      SELECT status, reason::text AS reason FROM refunds
       WHERE provider_refund_id = ${`revenuecat:${refund}`}`;
    expect({ ...row }).toEqual({ status: 'succeeded', reason: 'store_refund' });
    // The refund's history row is written once, not again on its retry.
    expect(now.history.filter((h) => h === 'refunded')).toHaveLength(1);
  });

  test('P-1039 L5: a second refund of a charge already refunded is processed, not kept', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `rr-${user}` })]);
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ refundedAt: at('2026-12-13T00:00:00Z') }) },
      purchases: {},
    });
    await run([await stored({ type: 'REFUND', ...base, transaction_id: `rr-${user}` })]);
    const again = await stored({ type: 'REFUND', ...base, transaction_id: `rr-${user}` });
    expect(await run([again])).toEqual({ processed: 1, failed: 0, waiting: false });
    expect((await state(user)).money).toEqual([
      { kind: 'purchase', status: 'refunded', cents: 250, env: 'sandbox' },
    ]);
  });

  test('P-1039 L6: a pause event read after the resume leaves the member unpaused', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `p-${user}` })]);
    // While the record says paused, the pause applies and access stops.
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ autoResumeAt: at('2027-01-20T00:00:00Z') }) },
      purchases: {},
    });
    const paused = await stored({ type: 'SUBSCRIPTION_PAUSED', ...base });
    expect(await run([paused])).toMatchObject({ processed: 1 });
    expect((await state(user)).sub?.status).toBe('paused');
    expect((await state(user)).plan).toBe('free');
    // Resumed at the store; a stale pause event is processed after it.
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored({ type: 'RENEWAL', ...base, transaction_id: `p2-${user}` })]);
    const stale = await stored({ type: 'SUBSCRIPTION_PAUSED', ...base });
    expect(await run([stale])).toMatchObject({ processed: 1 });
    const now = await state(user);
    expect(now.sub?.status).toBe('active');
    expect(now.plan).toBe('premium');
    expect(now.grants.filter((g) => g.live)).toEqual([
      { plan: 'premium', source: 'subscription', live: true },
    ]);
  });

  test('P-1039 L10: a failed entitlement signal is retried; one that still fails is logged and counted', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const lines = recordingLogger();
    const signals: string[] = [];
    const withSignal = (ids: string[], failures: number) => {
      let left = failures;
      return syncRevenueCatEvents(
        {
          database: worker,
          eventLock,
          revenueCat,
          logger: lines,
          notify: (m) => {
            signals.push(m);
            if (left > 0) {
              left -= 1;
              return Promise.reject(new Error('redis down'));
            }
            return Promise.resolve();
          },
        },
        { onlyEvents: ids, now: () => NOW },
      );
    };
    // One failure: the retry sends it.
    const first = await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `n-${user}` });
    expect(await withSignal([first], 1)).toEqual({ processed: 1, failed: 0, waiting: false });
    expect(signals).toEqual([user, user]);
    // Both tries fail: logged with the event's id only, and counted.
    signals.length = 0;
    const second = await stored({ type: 'RENEWAL', ...base, transaction_id: `n2-${user}` });
    expect(await withSignal([second], 2)).toEqual({
      processed: 1,
      failed: 0,
      waiting: false,
      notifyFailed: 1,
    });
    expect(signals).toEqual([user, user]);
    const line = lines.lines.find(
      (l) => l.message === 'billing.sync could not signal an entitlement change',
    );
    expect(line).toMatchObject({ level: 'error', fields: { event: second, error: 'Error' } });
    expect(JSON.stringify(lines.lines)).not.toContain(user);
    // The change itself stands.
    expect((await eventRow(second)).status).toBe('processed');
  });

  /** The member API's restore row (P-0511): `restore:<member>:<hour>`, verified by construction. */
  const restoreRow = async (user: string, eventId = `restore:${user}:${Date.now()}`) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('revenuecat', ${eventId}, 'RESTORE', true,
              ${JSON.stringify({ event: { id: eventId, type: 'RESTORE', app_user_id: user } })}::jsonb)
      RETURNING id::text AS id`;
    events.push(row!.id);
    return row!.id;
  };

  test('P-0511 restore: a held subscription is re-read and refreshed; access follows the store', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ expiresAt: at('2026-12-10T00:00:00Z') }) },
      purchases: {},
    });
    await run([await stored({ type: 'EXPIRATION', ...base })]);
    expect((await state(user)).sub).toMatchObject({ status: 'lapsed' });
    // Renewed at the store with no webhook reaching us; the member taps Restore.
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    notified.length = 0;
    const id = await restoreRow(user);
    expect(await run([id])).toEqual({ processed: 1, failed: 0, waiting: false });
    const after = await state(user);
    expect(after.sub).toMatchObject({ status: 'active', plan: 'premium' });
    expect(after.grants.filter((g) => g.live)).toEqual([
      { plan: 'premium', source: 'subscription', live: true },
    ]);
    expect(after.history.at(-1)).toBe('restored');
    expect(after.money).toEqual([]);
    expect(notified).toEqual([user]);
    expect((await eventRow(id)).status).toBe('processed');
  });

  test('P-1036: in production a restore of a sandbox subscription refreshes the row and grants nothing', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ expiresAt: at('2026-12-10T00:00:00Z'), sandbox: true }) },
      purchases: {},
    });
    await run([await stored({ type: 'EXPIRATION', ...base })], revenueCat, 'production');
    provider.set(user, { subscriptions: { [PREMIUM]: sub({ sandbox: true }) }, purchases: {} });
    const id = await restoreRow(user);
    expect(await run([id], revenueCat, 'production')).toMatchObject({ processed: 1 });
    const after = await state(user);
    expect(after.sub).toMatchObject({ status: 'active', plan: 'premium' });
    expect(after.grants.filter((g) => g.live)).toEqual([]);
    expect(after.plan).toBe('free');
  });

  const customers = async (user: string) =>
    (
      await owner<{ provider: string }[]>`
        SELECT provider::text AS provider FROM billing_customers
         WHERE user_id = ${user}::uuid ORDER BY provider`
    ).map((r) => r.provider);
  const restoreLog = (id: string) =>
    logger.lines.find(
      (l) => l.message === 'billing.sync restored a member' && l.fields?.event === id,
    )?.fields;

  test('P-0511 restore: a Google Play subscription is refreshed, and its customer row written', async () => {
    const user = await member();
    const PLAY = 'TBD:premium_monthly:google_play';
    const play = (extra: Partial<ProviderSubscription> = {}) =>
      sub({ store: 'play_store', ...extra });
    provider.set(user, {
      subscriptions: { [PLAY]: play({ expiresAt: at('2026-12-10T00:00:00Z') }) },
      purchases: {},
    });
    await run([
      await stored({
        type: 'EXPIRATION',
        store: 'PLAY_STORE',
        app_user_id: user,
        product_id: PLAY,
        original_transaction_id: `gpa-${user}`,
      }),
    ]);
    expect((await state(user)).sub).toMatchObject({ status: 'lapsed' });
    // The webhook wrote the customer row; take it away so the restore must write it.
    await owner`DELETE FROM billing_customers WHERE user_id = ${user}::uuid`;
    provider.set(user, { subscriptions: { [PLAY]: play() }, purchases: {} });
    const id = await restoreRow(user);
    expect(await run([id])).toEqual({ processed: 1, failed: 0, waiting: false });
    expect((await state(user)).sub).toMatchObject({ status: 'active', plan: 'premium' });
    expect(restoreLog(id)).toMatchObject({ restored: 1, skipped: [] });
    expect(await customers(user)).toEqual(['google_play']);
  });

  test('P-0511 restore: a record from another store never matches a held row of this store', async () => {
    const user = await member();
    const base = { app_user_id: user, product_id: PREMIUM, original_transaction_id: `otx-${user}` };
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored({ type: 'INITIAL_PURCHASE', ...base, transaction_id: `t-${user}` })]);
    const before = await state(user);
    // RevenueCat names the App Store product under Google Play: we hold no Play row for it.
    provider.set(user, {
      subscriptions: {
        [PREMIUM]: sub({ store: 'play_store', expiresAt: at('2026-12-10T00:00:00Z') }),
      },
      purchases: {},
    });
    const id = await restoreRow(user);
    expect(await run([id])).toEqual({ processed: 1, failed: 0, waiting: false });
    expect(restoreLog(id)).toMatchObject({ restored: 0, skipped: ['not_held'] });
    expect((await state(user)).sub).toEqual(before.sub);
  });

  test("P-0511 restore: another member's row for the same product never stands in for this one's", async () => {
    const user = await member();
    const other = await member();
    provider.set(user, {
      subscriptions: { [PREMIUM]: sub({ expiresAt: at('2026-12-10T00:00:00Z') }) },
      purchases: {},
    });
    await run([
      await stored({
        type: 'EXPIRATION',
        app_user_id: user,
        product_id: PREMIUM,
        original_transaction_id: `mine-${user}`,
      }),
    ]);
    // Another member's row for the same product, newer.
    provider.set(other, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([
      await stored({
        type: 'INITIAL_PURCHASE',
        app_user_id: other,
        product_id: PREMIUM,
        transaction_id: `theirs-${other}`,
        original_transaction_id: `theirs-${other}`,
      }),
    ]);
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const id = await restoreRow(user);
    expect(await run([id])).toEqual({ processed: 1, failed: 0, waiting: false });
    expect(restoreLog(id)).toMatchObject({ restored: 1, skipped: [] });
    expect((await state(user)).sub).toMatchObject({ status: 'active' });
  });

  test('P-0511 restore: a subscription we do not hold is left to its webhook (GAP-MOD10-54)', async () => {
    const user = await member();
    provider.set(user, { subscriptions: { [GOLD]: sub() }, purchases: {} });
    const id = await restoreRow(user);
    expect(await run([id])).toEqual({ processed: 1, failed: 0, waiting: false });
    const after = await state(user);
    expect(after.sub).toBeNull();
    expect(after.grants).toEqual([]);
    expect(after.plan).toBe('free');
  });

  test('P-0511 restore: a store Black Badge is recorded once, as its webhook would, and never twice', async () => {
    const user = await member();
    const badge = {
      storeTransactionId: `rbb-${user}`,
      purchasedAt: at('2026-12-14T10:00:00Z'),
      store: 'app_store',
      sandbox: true,
    };
    // A second badge purchase whose webhook never reached us: only the restore finds it.
    const missed = {
      ...badge,
      storeTransactionId: `rbb2-${user}`,
      purchasedAt: at('2026-12-14T11:00:00Z'),
    };
    provider.set(user, { subscriptions: {}, purchases: { [BADGE]: [badge, missed] } });
    // The first badge's own webhook, then two restores: one row per store transaction.
    await run([
      await stored({
        type: 'NON_RENEWING_PURCHASE',
        app_user_id: user,
        product_id: BADGE,
        transaction_id: `rbb-${user}`,
      }),
    ]);
    for (const hour of [1, 2]) {
      expect(await run([await restoreRow(user, `restore:${user}:${hour}`)])).toEqual({
        processed: 1,
        failed: 0,
        waiting: false,
      });
    }
    const rows = await worker.sql<{ id: string; kind: string; pending: boolean }[]>`
      SELECT provider_transaction_id AS id, kind::text AS kind,
             fulfilment_pending_at IS NOT NULL AS pending
        FROM transactions WHERE user_id = ${user}::uuid ORDER BY occurred_at`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { id: `rbb-${user}`, kind: 'purchase', pending: true },
      { id: `rbb2-${user}`, kind: 'purchase', pending: true },
    ]);
    // A badge is never granted here (MOD-10-API-09 fulfils it): no grant besides the fixture's.
    expect((await state(user)).grants).toEqual([]);
  });

  test('P-0511 restore: only a row named for its member acts; another id or member fails it', async () => {
    const user = await member();
    const other = await member();
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const foreign = await restoreRow(user, `restore:${other}:1`);
    const outside = await restoreRow(user, `rc-outside-${user}`);
    expect(await run([foreign, outside])).toEqual({ processed: 0, failed: 2, waiting: false });
    expect(await eventRow(foreign)).toMatchObject({ status: 'failed' });
    expect((await eventRow(outside)).log.at(-1)).toMatchObject({ error: 'unreadable_event' });
  });

  test('P-0511 restore: without the secret key the request waits as received', async () => {
    const user = await member();
    const id = await restoreRow(user);
    const off: RevenueCatClient = {
      subscriber: () => Promise.reject(new RevenueCatUnavailableError('unset')),
    };
    expect(await run([id], off)).toEqual({ processed: 0, failed: 0, waiting: true });
    expect(await eventRow(id)).toMatchObject({ status: 'received', attempts: 0 });
  });

  // P-1329 (TRX-1103; GAP-MOD10-74): credits that waited for a paid plan.
  const credit = async (user: string, days: number, applied = false) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO billing_credits (user_id, days, reason, applied_at)
      VALUES (${user}::uuid, ${days}, 'goodwill', ${applied ? new Date() : null})
      RETURNING id::text AS id`;
    return row!.id;
  };
  const credits = async (user: string) =>
    (
      await owner<
        { id: string; applied: boolean; grants: number; starts: Date | null; ends: Date | null }[]
      >`
        SELECT c.id::text AS id, c.applied_at IS NOT NULL AS applied,
               (SELECT count(*)::int FROM entitlement_grants g
                 WHERE g.source = 'restriction_credit' AND g.source_id = c.id) AS grants,
               (SELECT min(g.starts_at) FROM entitlement_grants g
                 WHERE g.source = 'restriction_credit' AND g.source_id = c.id) AS starts,
               (SELECT max(g.ends_at) FROM entitlement_grants g
                 WHERE g.source = 'restriction_credit' AND g.source_id = c.id) AS ends
          FROM billing_credits c WHERE c.user_id = ${user}::uuid ORDER BY c.created_at, c.id`
    ).map((r) => ({ ...r }));
  const purchaseOf = (user: string, n = 1) => ({
    type: 'INITIAL_PURCHASE',
    app_user_id: user,
    product_id: PREMIUM,
    transaction_id: `cr-${user}-${n}`,
    original_transaction_id: `ocr-${user}`,
  });

  test('P-1329: whole — every waiting credit is applied when a paid plan starts, back to back, once', async () => {
    const user = await member();
    const [a, b] = [await credit(user, 7), await credit(user, 3)];
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const first = await stored(purchaseOf(user));
    expect(await run([first])).toMatchObject({ processed: 1, failed: 0 });
    const after = await credits(user);
    expect(after.map((c) => [c.id, c.applied, c.grants])).toEqual([
      [a, true, 1],
      [b, true, 1],
    ]);
    // Back to back: the second runs from the end of the first.
    expect(after[1]!.starts!.getTime()).toBe(after[0]!.ends!.getTime());
    expect(after[0]!.ends!.getTime() - after[0]!.starts!.getTime()).toBe(7 * 86_400_000);
    // Retry: the same purchase stored again, and a renewal, grant nothing more.
    expect(await run([await stored(purchaseOf(user))])).toMatchObject({ processed: 1 });
    expect(await run([await stored({ ...purchaseOf(user, 2), type: 'RENEWAL' })])).toMatchObject({
      processed: 1,
    });
    expect((await credits(user)).map((c) => c.grants)).toEqual([1, 1]);
  });

  test('P-1329: partial — a credit applied earlier is left alone; only the waiting one is applied', async () => {
    const user = await member();
    const done = await credit(user, 5, true);
    const waiting = await credit(user, 2);
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored(purchaseOf(user))]);
    expect((await credits(user)).map((c) => [c.id, c.applied, c.grants])).toEqual([
      [done, true, 0],
      [waiting, true, 1],
    ]);
  });

  test('P-1329: none — no credit waits, or the plan is only a trial: nothing is applied until it converts', async () => {
    const plain = await member();
    provider.set(plain, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored(purchaseOf(plain))]);
    expect(await credits(plain)).toEqual([]);
    expect((await state(plain)).grants).toEqual([
      { plan: 'premium', source: 'subscription', live: true },
    ]);

    const user = await member();
    const waiting = await credit(user, 4);
    provider.set(user, {
      subscriptions: {
        [PREMIUM]: sub({ periodType: 'trial', expiresAt: at('2026-12-17T00:00:00Z') }),
      },
      purchases: {},
    });
    await run([await stored(purchaseOf(user))]);
    expect((await state(user)).sub).toMatchObject({ status: 'trialing' });
    expect((await credits(user)).map((c) => [c.applied, c.grants])).toEqual([[false, 0]]);
    // The trial converts: the plan is paid now, so the credit is applied.
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    await run([await stored({ ...purchaseOf(user, 2), type: 'RENEWAL' })]);
    expect((await credits(user)).map((c) => [c.id, c.applied, c.grants])).toEqual([
      [waiting, true, 1],
    ]);
  });

  test('P-1329: a credit that cannot be applied never blocks the plan: it waits, one alert, and the next event applies it', async () => {
    const user = await member();
    const stuck = await credit(user, 6);
    const alerts: unknown[] = [];
    const runWith = (ids: string[]) =>
      syncRevenueCatEvents(
        {
          database: worker,
          eventLock,
          revenueCat,
          deployment: 'sandbox',
          logger,
          notify: () => Promise.resolve(),
          notifier: {
            jobFailed: (failure) => (alerts.push(failure), Promise.resolve({ notified: 1 })),
          },
        },
        { onlyEvents: ids, now: () => NOW },
      );
    // The test's own failure: applying this one credit raises.
    await owner.unsafe(`
      CREATE OR REPLACE FUNCTION p1329_fail_credit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${stuck}'::uuid THEN RAISE EXCEPTION 'p1329 forced failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER p1329_fail_credit BEFORE UPDATE ON billing_credits
        FOR EACH ROW EXECUTE FUNCTION p1329_fail_credit();`);
    try {
      provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
      const first = await stored(purchaseOf(user));
      expect(await runWith([first])).toMatchObject({ processed: 1, failed: 0 });
      expect((await eventRow(first)).status).toBe('processed');
      const after = await state(user);
      expect(after.sub).toMatchObject({ status: 'active', plan: 'premium' });
      expect(after.plan).toBe('premium');
      expect((await credits(user)).map((c) => [c.applied, c.grants])).toEqual([[false, 0]]);
      expect(alerts).toEqual([
        { job: 'billing.sync', jobId: `credits:${user}`, reason: 'item_stuck' },
      ]);
    } finally {
      await owner.unsafe(`
        DROP TRIGGER IF EXISTS p1329_fail_credit ON billing_credits;
        DROP FUNCTION IF EXISTS p1329_fail_credit();`);
    }
    // Fixed: the member's next applied event applies it.
    await runWith([await stored({ ...purchaseOf(user, 2), type: 'RENEWAL' })]);
    expect((await credits(user)).map((c) => [c.id, c.applied, c.grants])).toEqual([
      [stuck, true, 1],
    ]);
    expect(alerts).toHaveLength(1);
  });

  test('the job: no key waits and says so; the Redis opened for the run is closed', async () => {
    const user = await member();
    await stored({ type: 'INITIAL_PURCHASE', app_user_id: user, product_id: PREMIUM });
    const saved = process.env.REVENUECAT_SECRET_API_KEY;
    delete process.env.REVENUECAT_SECRET_API_KEY;
    try {
      const closed: string[] = [];
      const lines = recordingLogger();
      const job = createBillingSync({
        revenueCat: revenueCatFromProcess,
        redis: () => ({
          del: () => Promise.resolve(0),
          publish: () => Promise.resolve(0),
          close: () => void closed.push('closed'),
        }),
      });
      await job.handle({}, { database: worker, logger: lines });
      expect(closed).toEqual(['closed']);
      expect(lines.lines.map((l) => l.message)).toContain(
        'billing.sync is waiting: RevenueCat is not configured',
      );
      expect((await state(user)).grants).toEqual([]);
    } finally {
      if (saved !== undefined) process.env.REVENUECAT_SECRET_API_KEY = saved;
    }
  });

  test('the job settings: no REDIS_URL means no signal Redis', () => {
    const saved = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
      expect(signalRedisFromProcess()).toBeNull();
      process.env.REDIS_URL = 'redis://127.0.0.1:1';
      const redis = signalRedisFromProcess();
      expect(redis).not.toBeNull();
      redis?.close();
    } finally {
      if (saved === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = saved;
    }
  });

  // P-1405 (TRX-1180): the vendor is asked with no transaction open; the event's session lock keeps
  // other runs off it meanwhile, and the replay re-reads the database before anything is written.
  test('P-1405: a slow re-query holds no transaction: the event row is free while RevenueCat answers; applied once', async () => {
    const user = await member();
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const bought = await stored({
      type: 'INITIAL_PURCHASE',
      app_user_id: user,
      product_id: PREMIUM,
      transaction_id: `tx-${user}-1`,
      original_transaction_id: `otx-${user}`,
    });
    let calls = 0;
    const seen: { locked: boolean; idleInTransaction: number }[] = [];
    const slow: RevenueCatClient = {
      subscriber: async (id) => {
        calls += 1;
        // From another connection: the row takes a lock at once, so no transaction holds it.
        const locked = await owner
          .begin(async (tx) => {
            await tx`SELECT id FROM webhook_events WHERE id = ${bought}::uuid FOR UPDATE NOWAIT`;
            return false;
          })
          .catch((error: { code?: string }) => {
            if (error.code === '55P03') return true;
            throw error;
          });
        const [idle] = await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND state LIKE 'idle in transaction%'
             AND query ILIKE '%webhook_events%' AND pid <> pg_backend_pid()`;
        seen.push({ locked, idleInTransaction: idle!.n });
        await Bun.sleep(2_000);
        return provider.get(id) ?? null;
      },
    };
    expect(await run([bought], slow)).toMatchObject({ processed: 1, failed: 0 });
    expect(calls).toBe(1);
    expect(seen).toEqual([{ locked: false, idleInTransaction: 0 }]);
    expect(await eventRow(bought)).toMatchObject({ status: 'processed', attempts: 1 });
    expect((await state(user)).grants).toEqual([
      { plan: 'premium', source: 'subscription', live: true },
    ]);
  });

  test('P-1405: a change made while RevenueCat answers is seen by the replay: the event taken meanwhile is left as it is', async () => {
    const user = await member();
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const bought = await stored({
      type: 'INITIAL_PURCHASE',
      app_user_id: user,
      product_id: PREMIUM,
      transaction_id: `tx-${user}-1`,
      original_transaction_id: `otx-${user}`,
    });
    const meanwhile: RevenueCatClient = {
      subscriber: async (id) => {
        // Between the attempts, as an admin's or another path's change would be.
        await owner`UPDATE webhook_events SET status = 'ignored' WHERE id = ${bought}::uuid`;
        return provider.get(id) ?? null;
      },
    };
    expect(await run([bought], meanwhile)).toMatchObject({ processed: 0, failed: 0 });
    expect(await eventRow(bought)).toMatchObject({ status: 'ignored', attempts: 0 });
    expect((await state(user)).sub).toBeNull();
  });

  test('P-1405: an event another run holds is left to it, untouched and not counted; applied once it is free', async () => {
    const user = await member();
    provider.set(user, { subscriptions: { [PREMIUM]: sub() }, purchases: {} });
    const bought = await stored({
      type: 'INITIAL_PURCHASE',
      app_user_id: user,
      product_id: PREMIUM,
      transaction_id: `tx-${user}-1`,
      original_transaction_id: `otx-${user}`,
    });
    let calls = 0;
    const counting: RevenueCatClient = {
      subscriber: (id) => {
        calls += 1;
        return Promise.resolve(provider.get(id) ?? null);
      },
    };
    const other = eventLockForTests();
    try {
      expect(await other.take(bought)).toBe(true);
      expect(await run([bought], counting)).toMatchObject({ processed: 0, failed: 0 });
      expect(calls).toBe(0);
      expect(await eventRow(bought)).toMatchObject({ status: 'received', attempts: 0 });
      await other.release(bought);
      expect(await run([bought], counting)).toMatchObject({ processed: 1, failed: 0 });
      expect(calls).toBe(1);
    } finally {
      await other.close();
    }
  });
});

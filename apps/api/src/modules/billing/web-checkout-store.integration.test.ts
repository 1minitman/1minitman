import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import type { FlutterwaveClient, PaymentLinkInput } from '@1minitman/billing';
import { createWebCheckout, createWebCheckoutModule, postgresWebCheckoutStore } from './index';

// MOD-10-API-04a (P-0512) on PostgreSQL: the web-checkout store's reads as the member (row
// security) and its one write, the verify hand-off to `billing.sync`. Rows this file creates are
// removed afterwards. The Flutterwave key below is a test value; no request leaves the process.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(memberUrl && ownerUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Web checkout store tests need DATABASE_URL and DATABASE_MIGRATION_URL in CI');
}

const reasonOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );

describe.skipIf(!ready)('the web checkout store on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const members: string[] = [];
  const refs: string[] = [];
  const handOffIds: string[] = [];
  const prices: Record<string, { id: string; product: number; cents: number }> = {};

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const rows = await owner<{ code: string; id: string; product: number; cents: number }[]>`
      SELECT p.code, pr.id::text AS id, p.id::int AS product, pr.amount_usd_cents::int AS cents
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE pr.provider = 'flutterwave' AND pr.is_active AND pr.valid_to IS NULL`;
    for (const r of rows) prices[r.code] = { id: r.id, product: r.product, cents: r.cents };
  });
  afterAll(async () => {
    if (members.length > 0) {
      const ids = members;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM sessions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM devices WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    if (handOffIds.length > 0) {
      await owner`DELETE FROM webhook_events
                   WHERE provider = 'flutterwave' AND event_id = ANY(${handOffIds}::text[])`;
    }
    if (refs.length > 0) {
      const ids = refs.map((r) => `verify:${r}`);
      await owner`DELETE FROM webhook_events
                   WHERE provider = 'flutterwave' AND event_id = ANY(${ids}::text[])`;
    }
    await owner.end();
    await database.close();
  });

  const member = async (verified = false) => {
    const id = crypto.randomUUID();
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`wcs-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    if (verified) {
      await setMemberRoleForTest(
        id,
        { role: 'ACTIVE', verified: true, grant: { source: 'badge' } },
        ownerUrl,
      );
    }
    return id;
  };
  const payment = async (user: string, code: string, status: 'succeeded' | 'failed') => {
    const price = prices[code]!;
    const txRef = `fw.${crypto.randomUUID()}`;
    await owner`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                failure_code, environment)
      VALUES (${user}::uuid, ${price.product}::smallint, ${price.id}::uuid, 'flutterwave',
              ${txRef}, ${`flutterwave:${txRef}`}, 'purchase', ${status}, ${price.cents},
              'card', ${status === 'failed' ? 'declined' : null}, 'sandbox')`;
    return txRef;
  };

  test('facts: e-mail, verified, a paid badge and a live subscription, as the member', async () => {
    const store = postgresWebCheckoutStore(database);
    const plain = await member();
    expect(await store.facts(plain)).toEqual({
      email: `wcs-${plain}@example.invalid`,
      verified: false,
      badgePaid: false,
      liveSubscription: false,
    });
    const paid = await member(true);
    await payment(paid, 'black_badge', 'succeeded');
    await owner`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 environment, status, current_period_start, current_period_end,
                                 latest_event_at)
      VALUES (${paid}::uuid, 'premium', ${prices.premium_monthly!.id}::uuid, 'flutterwave',
              ${`sub-${paid}`}, 'sandbox', 'active', now(), now() + interval '1 month', now())`;
    expect(await store.facts(paid)).toEqual({
      email: `wcs-${paid}@example.invalid`,
      verified: true,
      badgePaid: true,
      liveSubscription: true,
    });
    // A failed badge payment is not a paid badge; nobody's row is a default.
    const declined = await member();
    await payment(declined, 'black_badge', 'failed');
    expect((await store.facts(declined)).badgePaid).toBe(false);
    expect(await store.facts(crypto.randomUUID())).toEqual({
      email: null,
      verified: false,
      badgePaid: false,
      liveSubscription: false,
    });
  });

  test('rule 5 (P-0818): a held store subscription (on_hold) or a paused one is still live, so a new plan is refused', async () => {
    const store = postgresWebCheckoutStore(database);
    for (const status of ['on_hold', 'paused', 'grace', 'cancelled'] as const) {
      const id = await member(true);
      await owner`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   environment, status, current_period_start, current_period_end,
                                   latest_event_at, grace_ends_at, paused_at, paused_reason)
        VALUES (${id}::uuid, 'premium', ${prices.premium_monthly!.id}::uuid, 'flutterwave',
                ${`sub-${status}-${id}`}, 'sandbox', ${status}::subscription_status_t, now(),
                now() + interval '1 month', now(),
                ${status === 'grace' ? new Date(Date.now() + 86_400_000) : null},
                ${status === 'paused' ? new Date() : null},
                ${status === 'paused' ? 'suspension' : null})`;
      expect({ status, live: (await store.facts(id)).liveSubscription }).toEqual({
        status,
        live: true,
      });
    }
    // Ended ones are not: a lapsed plan leaves the member free to buy again.
    const ended = await member(true);
    await owner`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 environment, status, current_period_start, current_period_end,
                                 latest_event_at, lapsed_at)
      VALUES (${ended}::uuid, 'premium', ${prices.premium_monthly!.id}::uuid, 'flutterwave',
              ${`sub-lapsed-${ended}`}, 'sandbox', 'lapsed', now() - interval '2 months',
              now() - interval '1 month', now(), now() - interval '1 month')`;
    expect((await store.facts(ended)).liveSubscription).toBe(false);
  });

  test('rule 1 (P-0818): a paid Black Badge is a product, never a subscription: no live plan to change or cancel', async () => {
    const store = postgresWebCheckoutStore(database);
    const id = await member(true);
    await payment(id, 'black_badge', 'succeeded');
    expect(await store.facts(id)).toMatchObject({ badgePaid: true, liveSubscription: false });
    expect(await store.livePlan(id)).toBeNull();
    const [rows] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM subscriptions WHERE user_id = ${id}::uuid`;
    expect(rows!.n).toBe(0);
  });

  test('price: the active Flutterwave price for a product; none for an unknown code', async () => {
    const store = postgresWebCheckoutStore(database);
    const badge = await store.price('black_badge');
    expect(badge).toMatchObject({
      priceId: prices.black_badge!.id,
      amountUsdCents: prices.black_badge!.cents,
    });
    expect(typeof badge?.providerProductId).toBe('string');
    expect(await store.price('no_such_product')).toBeNull();
  });

  test('applied: succeeded or failed for the own reference, null for another member', async () => {
    const store = postgresWebCheckoutStore(database);
    const user = await member();
    const ok = await payment(user, 'black_badge', 'succeeded');
    const bad = await payment(user, 'black_badge', 'failed');
    expect(await store.applied(user, ok)).toBe('succeeded');
    expect(await store.applied(user, bad)).toBe('failed');
    expect(await store.applied(user, 'fw.unknown')).toBeNull();
    expect(await store.applied(await member(), ok)).toBeNull();
  });

  test('handOff: one stored verify event per reference, however often it is handed off', async () => {
    const store = postgresWebCheckoutStore(database);
    const txRef = `fw.${crypto.randomUUID()}`;
    refs.push(txRef);
    await store.handOff(txRef, '4242');
    await store.handOff(txRef, '4242');
    const rows = await owner<{ event_type: string; signature_valid: boolean; payload: unknown }[]>`
      SELECT event_type, signature_valid, payload FROM webhook_events
       WHERE provider = 'flutterwave' AND event_id = ${`verify:${txRef}`}`;
    expect([...rows]).toEqual([
      {
        event_type: 'charge.completed',
        signature_valid: true,
        payload: { source: 'verify', data: { id: '4242', tx_ref: txRef } },
      },
    ]);
  });

  test('P-0516 livePlan: the live subscription with the price it was paid at; none without one', async () => {
    const store = postgresWebCheckoutStore(database);
    const user = await member(true);
    expect(await store.livePlan(user)).toBeNull();
    const [sub] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 environment, status, current_period_start, current_period_end,
                                 latest_event_at)
      VALUES (${user}::uuid, 'premium', ${prices.premium_monthly!.id}::uuid, 'flutterwave', '77',
              'sandbox', 'active', '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z', now())
      RETURNING id::text AS id`;
    expect(await store.livePlan(user)).toEqual({
      id: sub!.id,
      provider: 'flutterwave',
      plan: 'premium',
      priceUsdCents: prices.premium_monthly!.cents,
      flutterwaveActionable: true,
      status: 'active',
      periodStart: new Date('2026-12-01T00:00:00Z'),
      periodEnd: new Date('2026-12-31T00:00:00Z'),
      cancelAtPeriodEnd: false,
      scheduledPlan: null,
    });
    // Our fallback id (Flutterwave named no subscription, GAP-MOD10-56): nothing to act on.
    await owner`UPDATE subscriptions SET provider_subscription_id = ${`fw-tx:${user}`} WHERE id = ${sub!.id}::uuid`;
    expect((await store.livePlan(user))?.flutterwaveActionable).toBe(false);
  });

  test('P-0516 handOffChange: one stored event per request (P-0875: keyed on the member’s Idempotency-Key)', async () => {
    const store = postgresWebCheckoutStore(database);
    const user = await member();
    const subscriptionId = crypto.randomUUID();
    await store.handOffChange({
      kind: 'cancel',
      subscriptionId,
      memberId: user,
      reasons: ['cost'],
      requestKey: 'key-a',
    });
    // The same request again (a retry): nothing new.
    await store.handOffChange({
      kind: 'cancel',
      subscriptionId,
      memberId: user,
      reasons: ['met'],
      requestKey: 'key-a',
    });
    // Another request: its own hand-off (a cancel after an admin's resume).
    await store.handOffChange({
      kind: 'cancel',
      subscriptionId,
      memberId: user,
      reasons: ['few'],
      requestKey: 'key-b',
    });
    await store.handOffChange({
      kind: 'downgrade',
      subscriptionId,
      memberId: user,
      plan: 'premium',
      requestKey: 'key-c',
    });
    // P-0935: the member's undo, once per key, applied as an admin's resume is.
    for (let i = 0; i < 2; i += 1) {
      await store.handOffChange({
        kind: 'uncancel',
        subscriptionId,
        memberId: user,
        requestKey: 'key-d',
      });
    }
    const rows = await owner<{ event_id: string; event_type: string; payload: unknown }[]>`
      SELECT event_id, event_type, payload FROM webhook_events
       WHERE provider = 'flutterwave' AND event_id LIKE ${`%:${subscriptionId}:%`}
       ORDER BY event_id`;
    handOffIds.push(...rows.map((r) => r.event_id));
    expect([...rows]).toEqual([
      {
        event_id: `cancel:${subscriptionId}:key-a`,
        event_type: 'subscription.cancel',
        payload: {
          source: 'cancel',
          data: { subscription_id: subscriptionId, member_id: user, reasons: ['cost'] },
        },
      },
      {
        event_id: `cancel:${subscriptionId}:key-b`,
        event_type: 'subscription.cancel',
        payload: {
          source: 'cancel',
          data: { subscription_id: subscriptionId, member_id: user, reasons: ['few'] },
        },
      },
      {
        event_id: `downgrade:${subscriptionId}:key-c`,
        event_type: 'subscription.downgrade',
        payload: {
          source: 'downgrade',
          data: { subscription_id: subscriptionId, member_id: user, plan: 'premium' },
        },
      },
      {
        event_id: `uncancel:${subscriptionId}:key-d`,
        event_type: 'subscription.uncancel',
        payload: {
          source: 'uncancel',
          data: {
            subscription_id: subscriptionId,
            member_id: user,
            requested_by: `member:${user}`,
          },
        },
      },
    ]);
  });

  test('P-0535 sessionDevice: the device of the member’s own session; none for another’s or none', async () => {
    const store = postgresWebCheckoutStore(database);
    const session = async (user: string, withDevice: boolean) => {
      const [device] = withDevice
        ? await owner<{ id: string }[]>`
            INSERT INTO devices (user_id, fingerprint_hash, platform)
            VALUES (${user}::uuid, ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))}, 'web')
            RETURNING id::text AS id`
        : [];
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO sessions (user_id, device_id, auth_method, client_kind, absolute_expires_at)
        VALUES (${user}::uuid, ${device?.id ?? null}::uuid, 'password', 'web', now() + interval '1 day')
        RETURNING id::text AS id`;
      return { session: row!.id, device: device?.id ?? null };
    };
    const me = await member();
    const mine = await session(me, true);
    expect(await store.sessionDevice(me, mine.session)).toBe(mine.device);
    expect(await store.sessionDevice(await member(), mine.session)).toBeNull();
    const bare = await session(me, false);
    expect(await store.sessionDevice(me, bare.session)).toBeNull();
    expect(await store.sessionDevice(me, crypto.randomUUID())).toBeNull();
  });

  test('P-0885 nextRenewal: one calendar month on by the database, as billing.sync sets a new web period', async () => {
    const store = postgresWebCheckoutStore(database);
    expect(await store.nextRenewal(new Date('2026-12-11T00:00:00Z'))).toEqual(
      new Date('2027-01-11T00:00:00Z'),
    );
    // The month's end is kept (no spill into March), exactly as flutterwave-sync.ts's expression.
    const at = new Date('2027-01-31T12:00:00Z');
    expect(await store.nextRenewal(at)).toEqual(new Date('2027-02-28T12:00:00Z'));
    const [sync] = await owner<{ next: Date }[]>`
      SELECT ${at.toISOString()}::timestamptz + interval '1 month' AS next`;
    expect(await store.nextRenewal(at)).toEqual(sync!.next);
  });

  test('P-0885: on the real store, the preview at an instant is what the change charges at that instant', async () => {
    const gold = prices.gold_monthly!;
    const [before] = await owner<{ ref: string }[]>`
      SELECT provider_product_id AS ref FROM prices WHERE id = ${gold.id}::uuid`;
    // The Gold payment plan loaded for this test only (seeded as TBD:, GAP-MOD10-12).
    await owner`UPDATE prices SET provider_product_id = 'it-p0885-gold' WHERE id = ${gold.id}::uuid`;
    try {
      const user = await member(true);
      await owner`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   environment, status, current_period_start, current_period_end,
                                   latest_event_at)
        VALUES (${user}::uuid, 'premium', ${prices.premium_monthly!.id}::uuid, 'flutterwave', '77',
                'sandbox', 'active', '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z', now())`;
      const links: PaymentLinkInput[] = [];
      const client = {
        createPaymentLink: (input: PaymentLinkInput) => {
          links.push(input);
          return Promise.resolve(`https://checkout.example.invalid/${input.txRef}`);
        },
      } as unknown as FlutterwaveClient;
      const checkout = createWebCheckout({
        store: postgresWebCheckoutStore(database),
        flutterwave: () => client,
        webUrl: 'https://web.example.invalid',
        now: () => new Date('2026-12-11T00:00:00Z'),
      });
      const caller = { memberId: user, sessionId: crypto.randomUUID(), clientKind: 'web' as const };
      const preview = await checkout.preview(caller, 'gold');
      expect(links).toEqual([]);
      const premium = prices.premium_monthly!.cents;
      // Twenty of thirty days unused, rounded half up (GAP-MOD10-10).
      const credit = Math.floor((premium * 20 * 86_400 * 2 + 30 * 86_400) / (2 * 30 * 86_400));
      expect(preview).toEqual({
        plan: 'gold',
        current_plan: 'premium',
        kind: 'upgrade',
        current_price_usd_cents: premium,
        new_price_usd_cents: gold.cents,
        credit_usd_cents: credit,
        due_usd_cents: gold.cents - credit,
        as_of: '2026-12-11T00:00:00.000Z',
        next_renewal_at: '2027-01-11T00:00:00.000Z',
        effective_at: null,
      });
      const changed = await checkout.change(caller, 'gold');
      expect(changed.due_usd_cents).toBe(preview.due_usd_cents);
      expect(changed.credit_usd_cents).toBe(preview.credit_usd_cents);
      expect(links.map((link) => link.amountUsdCents)).toEqual([preview.due_usd_cents!]);
    } finally {
      await owner`UPDATE prices SET provider_product_id = ${before!.ref} WHERE id = ${gold.id}::uuid`;
    }
  });

  test('the module: web only by default; configured, it reads the member before Flutterwave', async () => {
    const env = {
      APP_ENV: 'local',
      REVENUECAT_WEBHOOK_AUTH: '',
      FLUTTERWAVE_WEBHOOK_HASH: '',
      FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-not-a-real-key-X',
      BILLING_WEB_URL: 'http://localhost:5174',
    };
    const user = await member();
    await payment(user, 'black_badge', 'succeeded');
    const caller = { memberId: user, sessionId: crypto.randomUUID(), clientKind: 'web' as const };
    // Rule 2 by the session's client (P-0593): an app session is refused before anything is read.
    expect(
      await reasonOf(
        createWebCheckoutModule({ database, env }).checkout({ ...caller, clientKind: 'app' }),
      ),
    ).toBe('web_only');
    expect(await reasonOf(createWebCheckoutModule({ database, env }).checkout(caller))).toBe(
      'already_paid',
    );
    for (const off of [{ FLUTTERWAVE_SECRET_KEY: '' }, { BILLING_WEB_URL: '' }]) {
      const module = createWebCheckoutModule({
        database,
        env: { ...env, ...off },
      });
      expect(await reasonOf(module.checkout(caller))).toBe('dependency_unavailable');
    }
  });
});

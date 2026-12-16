import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, withMemberTx, type Database } from '@1minitman/db';
import postgres from 'postgres';
import {
  billingBadgePayment,
  billingCreditPort,
  billingEnvironmentsFor,
  billingPort,
  erasureBillingPort,
  type BadgePayment,
  type BillingPort,
  type CreditPort,
  type ErasureBillingPort,
} from './index';

// MOD-10-API-09 (P-0522, TRX-310) on PostgreSQL through the logins that call each adapter: the
// member API's Black Badge claim at submit, the console's credits and web-plan hand-offs, and
// MOD-16's erasure cancel. Fixtures and clean-up go through the owner; every row is this run's.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const DAY = 86_400_000;

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)('MOD-10 adapters on PostgreSQL', () => {
  let members: Database;
  let admin: Database;
  let owner: postgres.Sql;
  let n = 0;
  const ids: string[] = [];

  beforeAll(() => {
    members = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (ids.length > 0) {
      await owner`DELETE FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ANY(${ids}::text[])`;
      await owner`DELETE FROM refunds WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM badge_applications WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM billing_credits WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    await owner.end();
    await members.close();
    await admin.close();
  });

  const member = async (verified = false) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`bpa.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    if (verified) {
      await owner`UPDATE users SET is_verified = true, verified_at = now(), role = 'ACTIVE' WHERE id = ${row!.id}`;
    }
    ids.push(row!.id);
    return row!.id;
  };
  const priceOf = async (product: string, provider: string) => {
    const [row] = await owner<{ id: string; product: number; cents: number }[]>`
      SELECT pr.id::text AS id, pr.product_id AS product, pr.amount_usd_cents::int AS cents
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = ${product} AND pr.provider = ${provider}::payment_provider_t
       ORDER BY pr.version DESC LIMIT 1`;
    return row!;
  };
  const badgePurchase = async (
    who: string,
    provider: 'app_store' | 'flutterwave',
    environment: string,
  ) => {
    const price = await priceOf('black_badge', provider);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment, fulfilment_pending_at)
      VALUES (${who}, ${price.product}, ${price.id}, ${provider}, ${`p.${crypto.randomUUID()}`},
              ${`k.${crypto.randomUUID()}`}, 'purchase', 'succeeded', ${price.cents},
              ${provider === 'app_store' ? 'store' : 'card'}, ${environment}, now())
      RETURNING id::text AS id`;
    return row!.id;
  };
  const subscription = async (who: string, provider: 'flutterwave' | 'app_store') => {
    const price = await priceOf('premium_monthly', provider);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${who}, 'premium', ${price.id}, ${provider}, ${`s.${crypto.randomUUID()}`}, 'active',
              now() - interval '5 days', now() + interval '25 days')
      RETURNING id::text AS id`;
    return row!.id;
  };
  /** A paid grant as billing.sync writes them (through the owner here). */
  const paidGrant = async (
    who: string,
    from: Date,
    to: Date | null,
    revokedAt: Date | null = null,
  ) => {
    await owner`
      INSERT INTO entitlement_grants (user_id, source, plan_code, starts_at, ends_at, revoked_at,
                                      revoke_reason)
      VALUES (${who}, 'subscription', 'premium', ${from}, ${to}, ${revokedAt},
              ${revokedAt ? 'test' : null})`;
  };

  test('BadgePayment (#415 shape): a submit claims a served purchase and clears its pending mark; refunds read back', async () => {
    const adapter: BadgePayment = billingBadgePayment({
      environments: billingEnvironmentsFor('production'),
    });
    const buyer = await member();
    await badgePurchase(buyer, 'app_store', 'sandbox');
    const live = await badgePurchase(buyer, 'flutterwave', 'production');
    const [app] = await owner<{ id: string }[]>`
      INSERT INTO badge_applications (user_id) VALUES (${buyer}) RETURNING id::text AS id`;
    const claimed = await withMemberTx(members, buyer, (tx) =>
      adapter.paidBadgeTransaction(tx, buyer, app!.id),
    );
    const [pending] = await owner<{ pending: boolean }[]>`
      SELECT fulfilment_pending_at IS NOT NULL AS pending FROM transactions WHERE id = ${live}`;
    const nobody = await member();
    const none = await withMemberTx(members, nobody, (tx) =>
      adapter.paidBadgeTransaction(tx, nobody, app!.id),
    );
    const store = await badgePurchase(buyer, 'app_store', 'production');
    const refundOf = async (txn: string, status: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by)
        VALUES (${txn}, 100, 'badge_not_approved', ${status}, 'system') RETURNING id::text AS id`;
      return row!.id;
    };
    const apple = await refundOf(store, 'pending');
    const web = await refundOf(live, 'succeeded');
    const cancelled = await refundOf(live, 'cancelled');
    const views = await withAdminTx(admin, async (tx) => [
      await adapter.refundStatus(tx, null),
      await adapter.refundStatus(tx, apple),
      await adapter.refundStatus(tx, web),
      await adapter.refundStatus(tx, cancelled),
      await adapter.refundStatus(tx, crypto.randomUUID()),
    ]);
    expect({
      name: adapter.name,
      claimed,
      pending: pending!.pending,
      none,
      views,
      environments: [billingEnvironmentsFor('production'), billingEnvironmentsFor('staging')],
    }).toEqual({
      name: 'billing',
      claimed: { transactionId: live, provider: 'flutterwave' },
      pending: false,
      none: null,
      views: [
        { state: 'none', provider: null, apple_guidance: false },
        { state: 'pending', provider: 'app_store', apple_guidance: true },
        { state: 'succeeded', provider: 'flutterwave', apple_guidance: false },
        { state: 'failed', provider: 'flutterwave', apple_guidance: false },
        { state: 'none', provider: null, apple_guidance: false },
      ],
      environments: [['production'], ['production', 'sandbox']],
    });
  });

  test('CreditPort (#480 shape): owed days are the paid days the window overlapped, once; a credit is booked and applied', async () => {
    const port: CreditPort = billingCreditPort();
    const who = await member(true);
    await subscription(who, 'flutterwave');
    const now = Date.now();
    // Two overlapping paid grants, one revoked early, and an unpaid gap.
    await paidGrant(who, new Date(now - 20 * DAY), new Date(now - 10 * DAY));
    await paidGrant(who, new Date(now - 12 * DAY), null, new Date(now - 6 * DAY));
    const [restriction] = await owner<{ id: string }[]>`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, starts_at, ends_at)
      VALUES (${who}, 'suspended', 'moderator', 'harassment', now() - interval '15 days',
              now() - interval '1 day')
      RETURNING id::text AS id`;
    const window = {
      memberId: who,
      restrictionId: restriction!.id,
      startsAt: new Date(now - 15 * DAY).toISOString(),
      endsAt: new Date(now - 1 * DAY).toISOString(),
    };
    const owed = await withAdminTx(admin, (tx) => port.owedDays(tx, window));
    await withAdminTx(admin, (tx) =>
      port.credit(tx, { ...window, days: owed, reason: 'suspension_overturned' }),
    );
    const [credit] = await owner<{ days: number; part: number; applied: boolean }[]>`
      SELECT days, part, applied_at IS NOT NULL AS applied FROM billing_credits
       WHERE restriction_id = ${restriction!.id}`;
    const empty = await withAdminTx(admin, (tx) =>
      port.owedDays(tx, { ...window, startsAt: window.endsAt }),
    );
    // Days 15 to 6 ago were paid (the two grants, counted once), then nothing.
    expect({ owed, credit: { ...credit }, empty }).toEqual({
      owed: 9,
      credit: { days: 9, part: 1, applied: true },
      empty: 0,
    });
  });

  test('BillingPort (#395/#403 shape): web plans are handed off, store plans are not; credits apply; lost paid days counted', async () => {
    const port: BillingPort = billingPort(admin, { requestedBy: 'test:sanctions' });
    const web = await member(true);
    const sub = await subscription(web, 'flutterwave');
    const store = await member(true);
    await subscription(store, 'app_store');
    await port.pauseWebSubscription(web);
    await port.resumeWebSubscription(web);
    await port.cancelWebSubscriptionAtPeriodEnd(web);
    await port.pauseWebSubscription(store);
    const events = await owner<{ source: string; by: string }[]>`
      SELECT payload ->> 'source' AS source, payload -> 'data' ->> 'requested_by' AS by
        FROM webhook_events WHERE payload -> 'data' ->> 'subscription_id' = ${sub}
       ORDER BY received_at, id`;
    const [storeEvents] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ${store}`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO billing_credits (user_id, days, reason) VALUES (${web}, 2, 'goodwill')
      RETURNING id::text AS id`;
    const applied = await port.applyCredit(row!.id);
    await paidGrant(web, new Date(Date.now() - 3 * DAY), null);
    // A little under two days ago, so the count does not tip over as the clock moves on.
    const lost = await port.lostPaidDays(web, new Date(Date.now() - 2 * DAY + 3_600_000));
    expect({
      events: events.map((e) => ({ ...e })),
      store: storeEvents!.n,
      applied,
      lost,
    }).toEqual({
      events: [
        { source: 'pause', by: 'test:sanctions' },
        { source: 'resume', by: 'test:sanctions' },
        { source: 'cancel', by: 'test:sanctions' },
      ],
      store: 0,
      applied: { applied: true },
      lost: 2,
    });
  });

  test('MOD-16 erasure: the web plan is handed off for a cancel; none without one', async () => {
    const port: ErasureBillingPort = erasureBillingPort(admin);
    const web = await member(true);
    await subscription(web, 'flutterwave');
    const none = await member();
    expect([
      await port.cancelWebPlanForErasure(web),
      await port.cancelWebPlanForErasure(none),
    ]).toEqual([true, false]);
  });
});

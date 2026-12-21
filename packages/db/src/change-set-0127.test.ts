import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0127_billing_port_adapters.sql (MOD-10-API-09, P-0522, TRX-310) on a real
// database: the four definers behind MOD-10's adapters, their guards and grants, the Black Badge
// claim (GAP-MOD10-29), the web-plan hand-offs and the credit booking. Every case runs in an owner
// transaction that is rolled back, under the login that calls it in the apps.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** Runs `body` as `role` (with `memberId` as the member context when given); 'ok:<value>' or the code. */
const as = async <T>(tx: Tx, role: string, body: () => Promise<T>, memberId?: string) => {
  await tx`SAVEPOINT s`;
  try {
    if (memberId) await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    await tx.unsafe(`SET LOCAL ROLE ${role}`);
    const value = await body();
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
    await tx`RELEASE SAVEPOINT s`;
    return { ok: true as const, value };
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT s`;
    return { ok: false as const, code: (error as { code?: string }).code ?? 'error' };
  }
};

const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, country) VALUES (${`bp.${run}.${n}@example.test`}, 'NG')
    RETURNING id::text AS id`;
  return row!.id;
};

const priceOf = async (tx: Tx, product: string, provider: string) => {
  const [row] = await tx<{ id: string; product: number; cents: number }[]>`
    SELECT pr.id::text AS id, pr.product_id AS product, pr.amount_usd_cents::int AS cents
      FROM prices pr JOIN products p ON p.id = pr.product_id
     WHERE p.code = ${product} AND pr.provider = ${provider}::payment_provider_t
     ORDER BY pr.version DESC LIMIT 1`;
  return row!;
};

/** A succeeded Black Badge purchase waiting to be fulfilled; its id. */
const badgePurchase = async (
  tx: Tx,
  memberId: string,
  environment = 'production',
  minutesAgo = 10,
) => {
  const price = await priceOf(tx, 'black_badge', 'app_store');
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                              idempotency_key, kind, status, amount_usd_cents, payment_method,
                              environment, occurred_at, fulfilment_pending_at)
    VALUES (${memberId}::uuid, ${price.product}, ${price.id}::uuid, 'app_store',
            ${`rc.${crypto.randomUUID()}`}, ${`t.${crypto.randomUUID()}`}, 'purchase', 'succeeded',
            ${price.cents}, 'store', ${environment}, now() - make_interval(mins => ${minutesAgo}),
            now())
    RETURNING id::text AS id`;
  return row!.id;
};

const application = async (tx: Tx, memberId: string) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO badge_applications (user_id) VALUES (${memberId}::uuid) RETURNING id::text AS id`;
  return row!.id;
};

/** A live Premium subscription of `provider`; its id. */
const subscription = async (tx: Tx, memberId: string, provider: 'flutterwave' | 'app_store') => {
  const price = await priceOf(tx, 'premium_monthly', provider);
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                               status, current_period_start, current_period_end)
    VALUES (${memberId}::uuid, 'premium', ${price.id}::uuid, ${provider}, ${`sub.${crypto.randomUUID()}`},
            'active', now() - interval '5 days', now() + interval '25 days')
    RETURNING id::text AS id`;
  return row!.id;
};

const claim = (tx: Tx, memberId: string, app: string, envs: string[]) =>
  tx<{ id: string }[]>`
    SELECT transaction_id::text AS id FROM claim_badge_payment(${memberId}::uuid, ${app}::uuid,
                                                               ${`{${envs.join(',')}}`}::text[])`;

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0127 · the definers behind MOD-10’s adapters', () => {
  test('four guarded definers with a pinned search path, not callable by PUBLIC, granted to their callers only', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker
        FROM pg_proc p
       WHERE p.proname IN ('claim_badge_payment', 'request_web_billing_handoff',
                           'record_billing_credit', 'apply_billing_credit')
       ORDER BY p.proname`;
    const shape = { definer: true, config: ['search_path=public, pg_temp'], public: false };
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { name: 'apply_billing_credit', ...shape, api: false, admin: true, worker: true },
      { name: 'claim_badge_payment', ...shape, api: true, admin: false, worker: false },
      { name: 'record_billing_credit', ...shape, api: false, admin: true, worker: true },
      { name: 'request_web_billing_handoff', ...shape, api: false, admin: true, worker: true },
    ]);
  });

  test('GAP-MOD10-29: a submit claims the oldest free purchase of a served environment and clears its pending mark', async () => {
    const seen = await rolledBack(async (tx) => {
      const buyer = await member(tx);
      const older = await badgePurchase(tx, buyer, 'production', 30);
      const newer = await badgePurchase(tx, buyer, 'production', 5);
      const sandbox = await badgePurchase(tx, buyer, 'sandbox', 60);
      // One open application per member (uq_badge_open): the one already holding the older purchase
      // is another member's; the claim skips any purchase another application holds.
      const held = await application(tx, await member(tx));
      const mine = await application(tx, buyer);
      await tx`UPDATE badge_applications SET payment_transaction_id = ${older}::uuid WHERE id = ${held}::uuid`;
      const production = await as(
        tx,
        'app_api',
        () => claim(tx, buyer, mine, ['production']),
        buyer,
      );
      const everywhere = await as(
        tx,
        'app_api',
        () => claim(tx, buyer, mine, ['production', 'sandbox']),
        buyer,
      );
      const pending = await tx<{ id: string; pending: boolean }[]>`
        SELECT id::text AS id, fulfilment_pending_at IS NOT NULL AS pending
          FROM transactions WHERE user_id = ${buyer}::uuid`;
      const other = await member(tx);
      const notMine = await as(tx, 'app_api', () => claim(tx, buyer, mine, ['production']), other);
      const none = await as(tx, 'app_api', () => claim(tx, other, mine, ['production']), other);
      return {
        production: production.ok ? production.value.map((r) => r.id) : production.code,
        everywhere: everywhere.ok ? everywhere.value.map((r) => r.id) : everywhere.code,
        pending: Object.fromEntries(pending.map((r) => [r.id, r.pending])),
        notMine: notMine.ok ? 'ok' : notMine.code,
        none: none.ok ? none.value.length : none.code,
        ids: { older, newer, sandbox },
      };
    });
    expect(seen).toEqual({
      production: [seen.ids.newer],
      // The oldest free one across both environments is the sandbox purchase.
      everywhere: [seen.ids.sandbox],
      pending: { [seen.ids.older]: true, [seen.ids.newer]: false, [seen.ids.sandbox]: false },
      notMine: '42501',
      none: 0,
      ids: seen.ids,
    });
  });

  test('review: a purchase being or already refunded is never claimed; a cancelled refund no longer counts', async () => {
    const seen = await rolledBack(async (tx) => {
      const buyer = await member(tx);
      const refunded = await badgePurchase(tx, buyer, 'production', 20);
      const [refund] = await tx<{ id: string }[]>`
        INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by)
        VALUES (${refunded}::uuid, 100, 'duplicate', 'pending', 'system')
        RETURNING id::text AS id`;
      const mine = await application(tx, buyer);
      const claimed = await as(tx, 'app_api', () => claim(tx, buyer, mine, ['production']), buyer);
      // Cancelled, the refund no longer counts: the purchase pays again.
      await tx`UPDATE refunds SET status = 'cancelled' WHERE id = ${refund!.id}::uuid`;
      const again = await as(tx, 'app_api', () => claim(tx, buyer, mine, ['production']), buyer);
      return {
        claimed: claimed.ok ? claimed.value.length : claimed.code,
        again: again.ok ? again.value.map((r) => r.id === refunded) : again.code,
      };
    });
    expect(seen).toEqual({ claimed: 0, again: [true] });
  });

  test('hand-offs for a web plan: pause and resume once per request, a ban cancel and an erasure once; none for a store plan', async () => {
    const seen = await rolledBack(async (tx) => {
      const web = await member(tx);
      const sub = await subscription(tx, web, 'flutterwave');
      const store = await member(tx);
      await subscription(tx, store, 'app_store');
      const ask = async (who: string, kind: string) => {
        const r = await as(
          tx,
          'app_admin_api',
          () =>
            tx<
              { e: string | null }[]
            >`SELECT request_web_billing_handoff(${who}::uuid, ${kind}, 'test') AS e`,
        );
        return r.ok ? r.value[0]!.e : r.code;
      };
      const ids = [
        await ask(web, 'pause'),
        await ask(web, 'pause'),
        await ask(web, 'resume'),
        await ask(web, 'cancel_at_period_end'),
        await ask(web, 'cancel_at_period_end'),
        await ask(web, 'erasure_cancel'),
      ];
      const rows = await tx<{ type: string; source: string; member: string }[]>`
        SELECT event_type AS type, payload ->> 'source' AS source,
               payload -> 'data' ->> 'member_id' AS member
          FROM webhook_events
         WHERE provider = 'flutterwave' AND payload -> 'data' ->> 'subscription_id' = ${sub}
         ORDER BY received_at, id`;
      const memberCalls = await as(
        tx,
        'app_admin_api',
        () => tx`SELECT request_web_billing_handoff(${web}::uuid, 'pause', 'test')`,
        web,
      );
      const unknown = await ask(web, 'refund');
      return {
        shapes: ids.map((id) => (id ?? '').replace(sub, 'S').replace(/:[0-9a-f-]{36}$/, ':R')),
        // P-0763: this test writes every hand-off in one transaction, so all share one received_at
        // (now()), and a uuid_v7 id does not keep insertion order inside one millisecond. The rows
        // are compared as a sorted list: how many of each hand-off. Production writes one hand-off
        // per transaction (strictly later received_at), so billing.sync's order is not at stake.
        rows: rows.map((r) => `${r.type}/${r.source}/${r.member === web}`).sort(),
        store: await ask(store, 'pause'),
        member: memberCalls.ok ? 'ok' : memberCalls.code,
        unknown,
      };
    });
    expect(seen).toEqual({
      shapes: ['pause:S:R', 'pause:S:R', 'resume:S:R', 'cancel:S', 'cancel:S', 'erasure_cancel:S'],
      rows: [
        'subscription.cancel/cancel/true',
        'subscription.erasure_cancel/erasure_cancel/true',
        'subscription.pause/pause/true',
        'subscription.pause/pause/true',
        'subscription.resume/resume/true',
      ],
      store: null,
      member: '42501',
      unknown: '22023',
    });
  });

  test('credits: the next part per restriction and reason, applied as a back-to-back restriction_credit grant; none without a paid plan', async () => {
    const seen = await rolledBack(async (tx) => {
      const paid = await member(tx);
      await tx`UPDATE users SET is_verified = true, verified_at = now(), role = 'ACTIVE' WHERE id = ${paid}::uuid`;
      await subscription(tx, paid, 'flutterwave');
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, starts_at, ends_at)
        VALUES (${paid}::uuid, 'suspended', 'moderator', 'harassment', now() - interval '6 days',
                now() - interval '1 day')
        RETURNING id::text AS id`;
      const restriction = r!.id;
      const book = async (who: string, days: number) => {
        const r = await as(
          tx,
          'app_worker',
          () =>
            tx<{ id: string }[]>`
            SELECT record_billing_credit(${who}::uuid, ${restriction}::uuid, ${days}::int,
                                         'suspension_overturned')::text AS id`,
        );
        if (!r.ok) throw new Error(r.code);
        return r.value[0]!.id;
      };
      const first = await book(paid, 3);
      const second = await book(paid, 2);
      const credits = await tx<{ part: number; applied: boolean }[]>`
        SELECT part, applied_at IS NOT NULL AS applied FROM billing_credits
         WHERE restriction_id = ${restriction}::uuid ORDER BY part`;
      const grants = await tx<{ plan: string; days: number; source: string }[]>`
        SELECT plan_code::text AS plan, source::text AS source,
               round(extract(epoch FROM ends_at - starts_at) / 86400)::int AS days
          FROM entitlement_grants WHERE user_id = ${paid}::uuid AND source = 'restriction_credit'
         ORDER BY starts_at`;
      const [chain] = await tx<{ back_to_back: boolean }[]>`
        SELECT (SELECT starts_at FROM entitlement_grants WHERE source_id = ${second}::uuid)
             = (SELECT ends_at FROM entitlement_grants WHERE source_id = ${first}::uuid) AS back_to_back`;
      const again = await as(
        tx,
        'app_admin_api',
        () => tx<{ a: boolean }[]>`SELECT apply_billing_credit(${first}::uuid) AS a`,
      );
      const free = await member(tx);
      const unpaid = await book(free, 4);
      const [waiting] = await tx<{ applied: boolean }[]>`
        SELECT applied_at IS NOT NULL AS applied FROM billing_credits WHERE id = ${unpaid}::uuid`;
      const byMember = await as(
        tx,
        'app_api',
        () => tx`SELECT record_billing_credit(${paid}::uuid, ${restriction}::uuid, 1, 'goodwill')`,
        paid,
      );
      return {
        credits: credits.map((c) => ({ ...c })),
        grants: grants.map((g) => ({ ...g })),
        backToBack: chain!.back_to_back,
        again: again.ok ? again.value[0]!.a : again.code,
        waiting: waiting!.applied,
        byMember: byMember.ok ? 'ok' : byMember.code,
      };
    });
    expect(seen).toEqual({
      credits: [
        { part: 1, applied: true },
        { part: 2, applied: true },
      ],
      grants: [
        { plan: 'premium', source: 'restriction_credit', days: 3 },
        { plan: 'premium', source: 'restriction_credit', days: 2 },
      ],
      backToBack: true,
      again: true,
      waiting: false,
      byMember: '42501',
    });
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { BadgePaymentError } from '../verification/badge-payment';
import { billingBadgeRefunds, billingWorkerPort, type WorkerSystemRefunds } from './port-adapters';

// MOD-10-API-09 (P-0522, TRX-310) on PostgreSQL with the worker login: MOD-06's BadgeRefunds over
// P-0519's system refund command (a recording fake until P-0519 lands; the interim interface), and
// MOD-05's BillingPort for the worker's restriction jobs.

describe.skipIf(!databaseTestsReady || !migrationUrl)('MOD-10 worker adapters', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const ids: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (ids.length > 0) {
      await owner`DELETE FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ANY(${ids}::text[])`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM billing_credits WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  const member = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`bpw.${crypto.randomUUID()}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    ids.push(row!.id);
    return row!.id;
  };
  const purchase = async (who: string) => {
    const [price] = await owner<{ id: string; product: number }[]>`
      SELECT pr.id::text AS id, pr.product_id AS product FROM prices pr
        JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'black_badge' AND pr.provider = 'flutterwave'
       ORDER BY pr.version DESC LIMIT 1`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method)
      VALUES (${who}, ${price!.product}, ${price!.id}, 'flutterwave', ${`p.${crypto.randomUUID()}`},
              ${`k.${crypto.randomUUID()}`}, 'purchase', 'succeeded', 1999, 'card')
      RETURNING id::text AS id`;
    return row!.id;
  };
  const codeOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      if (!(error instanceof BadgePaymentError)) throw error;
      return error.code;
    }
  };

  test('BadgeRefunds: the full price, once per application (its key); the result mapped as agreed with P-0519', async () => {
    const calls: Parameters<WorkerSystemRefunds['request']>[0][] = [];
    const answers: Awaited<ReturnType<WorkerSystemRefunds['request']>>[] = [
      { ok: true, refundId: 'r-1', guided: false },
      { ok: true, refundId: 'r-2', guided: true },
      { ok: false, code: 'not_found' },
      { ok: false, code: 'validation' },
    ];
    const refunds: WorkerSystemRefunds = {
      request: (input) => {
        calls.push(input);
        return Promise.resolve(answers.shift()!);
      },
    };
    const adapter = billingBadgeRefunds(refunds, worker);
    const who = await member();
    const txn = await purchase(who);
    const ask = (app: string) =>
      adapter.refund({ applicationId: app, transactionId: txn, reason: 'badge_not_approved' });
    const results = [await ask('a1'), await ask('a2')];
    const failures = [
      await codeOf(ask('a3')),
      await codeOf(ask('a4')),
      await codeOf(
        adapter.refund({
          applicationId: 'a5',
          transactionId: crypto.randomUUID(),
          reason: 'badge_not_approved',
        }),
      ),
      await codeOf(
        billingBadgeRefunds({ request: () => Promise.reject(new Error('down')) }, worker).refund({
          applicationId: 'a6',
          transactionId: txn,
          reason: 'badge_not_approved',
        }),
      ),
    ];
    expect({
      name: adapter.name,
      results,
      failures,
      first: calls[0],
    }).toEqual({
      name: 'billing',
      results: [
        { refundId: 'r-1', guidedAppleStep: false },
        { refundId: 'r-2', guidedAppleStep: true },
      ],
      failures: [
        'unknown_transaction',
        'unknown_transaction',
        'unknown_transaction',
        'provider_error',
      ],
      first: {
        transactionId: txn,
        amountUsdCents: 1999,
        reason: 'badge_not_approved',
        accessAction: 'not_applicable',
        idempotencyKey: 'badge_refund:a1',
      },
    });
  });

  test('BillingPort for the worker: a web plan is handed off, credits wait without a paid plan, no paid days without grants', async () => {
    const port = billingWorkerPort(worker, { requestedBy: 'test:restrictions-expire' });
    const who = await member();
    const [price] = await owner<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave' ORDER BY pr.version DESC LIMIT 1`;
    await port.pauseWebSubscription(who); // no web plan yet: nothing
    await owner`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${who}, 'premium', ${price!.id}, 'flutterwave', ${`s.${crypto.randomUUID()}`},
              'cancelled', now() - interval '5 days', now() + interval '25 days')`;
    await port.resumeWebSubscription(who);
    await port.cancelWebSubscriptionAtPeriodEnd(who);
    const sources = await owner<{ source: string }[]>`
      SELECT payload ->> 'source' AS source FROM webhook_events
       WHERE payload -> 'data' ->> 'member_id' = ${who} ORDER BY received_at, id`;
    const free = await member();
    const [credit] = await owner<{ id: string }[]>`
      INSERT INTO billing_credits (user_id, days, reason) VALUES (${free}, 3, 'goodwill')
      RETURNING id::text AS id`;
    expect({
      sources: sources.map((s) => s.source),
      applied: await port.applyCredit(credit!.id),
      lost: await withWorkerTx(worker, (tx) =>
        port.lostPaidDays(tx, free, new Date(Date.now() - 5 * 86_400_000)),
      ),
    }).toEqual({ sources: ['resume', 'cancel'], applied: { applied: false }, lost: 0 });
  });
});

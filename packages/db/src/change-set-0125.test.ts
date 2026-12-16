import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0125_refund_amount_guard.sql (MOD-10-API-08a, P-0519; rule 15; TRX-308): a
// refund never takes more than the transaction paid less the refunds waiting or made, including
// two asked at the same moment; a failed or cancelled refund frees its amount; only a paid
// transaction is refunded. Also the `billing.disputes_sync` job row.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 3, onnotice: () => {} });
const users: string[] = [];

afterAll(async () => {
  if (users.length > 0) {
    await owner`DELETE FROM refunds WHERE transaction_id IN
                  (SELECT id FROM transactions WHERE user_id = ANY(${users}::uuid[]))`;
    await owner`DELETE FROM transactions WHERE user_id = ANY(${users}::uuid[])`;
    await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
  }
  await owner.end();
});

/** A paid transaction of 250 cents, of a new member. */
const paid = async (status = 'succeeded') => {
  const user = crypto.randomUUID();
  await owner`
    INSERT INTO users (id, email, first_name, status, onboarding_step)
    VALUES (${user}, ${`cs125-${user}@example.invalid`}, 'Test', 'active', 10)`;
  users.push(user);
  const [price] = await owner<{ id: string; product: number }[]>`
    SELECT pr.id::text AS id, p.id::int AS product FROM prices pr JOIN products p ON p.id = pr.product_id
     WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave' AND pr.valid_to IS NULL`;
  const ref = crypto.randomUUID();
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                              idempotency_key, kind, status, amount_usd_cents, payment_method,
                              environment)
    VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'flutterwave', ${ref},
            ${`cs125:${ref}`}, 'purchase', ${status}::transaction_status_t, 250, 'card', 'sandbox')
    RETURNING id::text AS id`;
  return row!.id;
};
const refund = (
  sql: postgres.Sql | postgres.TransactionSql,
  transactionId: string,
  cents: number,
) =>
  sql`
    INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by, idempotency_key)
    VALUES (${transactionId}::uuid, ${cents}, 'service_issue', 'pending', 'system',
            ${`cs125:${crypto.randomUUID()}`})
    RETURNING id::text AS id`;
const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );

describe.skipIf(!ready)('migration 0125: refunds never pass what was paid (rule 15)', () => {
  test('pending, processing and succeeded refunds count; failed and cancelled ones free their amount', async () => {
    const tx = await paid();
    const [first] = await refund(owner, tx, 150);
    expect(await codeOf(refund(owner, tx, 101))).toBe('23514');
    await owner`UPDATE refunds SET status = 'processing' WHERE id = ${first!.id}::uuid`;
    expect(await codeOf(refund(owner, tx, 101))).toBe('23514');
    await owner`UPDATE refunds SET status = 'succeeded' WHERE id = ${first!.id}::uuid`;
    expect(await codeOf(refund(owner, tx, 101))).toBe('23514');
    expect(await codeOf(refund(owner, tx, 100))).toBe('ok');
    // A failed refund holds nothing.
    await owner`UPDATE refunds SET status = 'failed' WHERE transaction_id = ${tx}::uuid AND amount_usd_cents = 100`;
    expect(await codeOf(refund(owner, tx, 100))).toBe('ok');
    // Raising an amount is checked too.
    expect(
      await codeOf(owner`UPDATE refunds SET amount_usd_cents = 151 WHERE id = ${first!.id}::uuid`),
    ).toBe('23514');
  });

  test('two refunds of one transaction at once: the second waits for the first and is refused', async () => {
    const tx = await paid();
    const outcomes = await Promise.all([
      codeOf(
        owner.begin(async (t) => {
          await refund(t, tx, 200);
          await t`SELECT pg_sleep(0.3)`;
        }),
      ),
      codeOf(
        (async () => {
          await Bun.sleep(50);
          return owner.begin((t) => refund(t, tx, 100));
        })(),
      ),
    ]);
    expect(outcomes.sort()).toEqual(['23514', 'ok']);
    const [held] = await owner<{ total: number }[]>`
      SELECT coalesce(sum(amount_usd_cents), 0)::int AS total FROM refunds WHERE transaction_id = ${tx}::uuid`;
    expect(held!.total).toBe(200);
  });

  test('a repeat of a stored refund is left to its ON CONFLICT, at once or later', async () => {
    const tx = await paid();
    const key = `cs125:repeat:${crypto.randomUUID()}`;
    const again = (sql: postgres.Sql | postgres.TransactionSql) => sql`
      INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by, idempotency_key)
      VALUES (${tx}::uuid, 250, 'service_issue', 'pending', 'system', ${key})
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id::text AS id`;
    const made = await Promise.all([
      owner.begin(async (t) => {
        const rows = await again(t);
        await t`SELECT pg_sleep(0.2)`;
        return rows.length;
      }),
      (async () => {
        await Bun.sleep(50);
        return (await owner.begin((t) => again(t))).length;
      })(),
    ]);
    expect(made.sort()).toEqual([0, 1]);
    expect((await again(owner)).length).toBe(0);
  });

  test('only a paid transaction is refunded', async () => {
    expect(await codeOf(refund(owner, await paid('failed'), 1))).toBe('23514');
    expect(await codeOf(refund(owner, await paid('partially_refunded'), 1))).toBe('ok');
  });

  test('billing.disputes_sync: hourly at :35, runnable now, not destructive', async () => {
    const [job] = await owner`
      SELECT cron, run_now_allowed, is_destructive, module FROM worker_jobs
       WHERE name = 'billing.disputes_sync'`;
    expect({ ...job }).toEqual({
      cron: '35 * * * *',
      run_now_allowed: true,
      is_destructive: false,
      module: 'A20',
    });
  });
});

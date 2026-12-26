import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { asc, eq, sql } from 'drizzle-orm';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withAdminTx } from '../transactions';
import {
  BILLING_INTERVALS,
  billingCredits,
  DISPUTE_STATUSES,
  GRANT_SOURCES,
  invoiceCounter,
  PAY_METHODS,
  PAYMENT_PROVIDERS,
  planCompareRows,
  plans,
  prices,
  PRODUCT_KINDS,
  products,
  REFUND_REASONS,
  roleEntitlements,
  SUBSCRIPTION_EVENTS,
  SUBSCRIPTION_STATUSES,
  TRANSACTION_KINDS,
  TRANSACTION_STATUSES,
} from './index';

// MOD-10-DB-01 (P-0504): the billing models read and write their tables on PostgreSQL 16
// [1MM-STD-01 §3.3 Models]; columns, types and defaults are the schema lint's (schema-lint.test.ts),
// which covers every model. Every written row is rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('MOD-10 Drizzle models on PostgreSQL', () => {
  let admin: Database;

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  /** Runs `fn` in an admin transaction, rolls it back and returns what `fn` returned. */
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  beforeAll(() => {
    admin = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
  });
  afterAll(() => admin.close());

  test('the billing enums are the database’s, in order', async () => {
    const rows = await admin.db.execute<{ name: string; labels: string[] }>(sql`
      SELECT t.typname AS name, array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
        FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
       WHERE t.typname IN ('payment_provider_t', 'product_kind_t', 'billing_interval_t',
                           'subscription_status_t', 'subscription_event_t', 'transaction_kind_t',
                           'transaction_status_t', 'pay_method_t', 'refund_reason_t',
                           'dispute_status_t', 'grant_source_t')
       GROUP BY 1`);
    const live = Object.fromEntries(rows.map((r) => [r.name, r.labels]));
    expect(live).toEqual({
      payment_provider_t: [...PAYMENT_PROVIDERS],
      product_kind_t: [...PRODUCT_KINDS],
      billing_interval_t: [...BILLING_INTERVALS],
      subscription_status_t: [...SUBSCRIPTION_STATUSES],
      subscription_event_t: [...SUBSCRIPTION_EVENTS],
      transaction_kind_t: [...TRANSACTION_KINDS],
      transaction_status_t: [...TRANSACTION_STATUSES],
      pay_method_t: [...PAY_METHODS],
      refund_reason_t: [...REFUND_REASONS],
      dispute_status_t: [...DISPUTE_STATUSES],
      grant_source_t: [...GRANT_SOURCES],
    });
  });

  test('plans, prices and the entitlement matrix read through the models', async () => {
    const planRows = await admin.db
      .select({ code: plans.code, rank: plans.rank })
      .from(plans)
      .orderBy(asc(plans.rank));
    expect(planRows.map((p) => p.code)).toEqual(['free', 'premium', 'gold']);
    const current = await admin.db
      .select({ product: products.code, cents: prices.amountUsdCents })
      .from(prices)
      .innerJoin(products, eq(products.id, prices.productId))
      .where(eq(prices.provider, 'flutterwave'));
    expect(Object.fromEntries(current.map((p) => [p.product, p.cents]))).toMatchObject({
      black_badge: 100,
      premium_monthly: 250,
      gold_monthly: 975,
    });
    const matrix = await admin.db.select().from(roleEntitlements);
    expect(matrix).toHaveLength(26 * 5); // 0303 (P-1034): discovery.incognito
  });

  test('compare rows: 26, each naming its entitlement (0113; 0303 adds discovery.incognito)', async () => {
    const rows = await admin.db
      .select({ key: planCompareRows.key, entitlement: planCompareRows.entitlementKey })
      .from(planCompareRows)
      .orderBy(asc(planCompareRows.sort));
    expect(rows).toHaveLength(26);
    expect(rows[0]).toEqual({
      key: 'discovery_specs_per_day',
      entitlement: 'discovery.specs_per_day',
    });
  });

  test('the invoice counter: locked, read and advanced in one transaction (TRX-080)', async () => {
    const issued = await rolledBack(async (tx) => {
      const [row] = await tx
        .select({ next: invoiceCounter.nextNumber })
        .from(invoiceCounter)
        .for('update');
      const [after] = await tx
        .update(invoiceCounter)
        .set({ nextNumber: sql`${invoiceCounter.nextNumber} + 1` })
        .returning({ next: invoiceCounter.nextNumber });
      return { issued: row!.next, next: after!.next };
    });
    expect(issued.next).toBe(issued.issued + 1);
  });

  test('a credit in parts through the model; the same part twice is refused (GAP-MOD10-14)', async () => {
    const outcome = await rolledBack(async (tx) => {
      const [user] = await tx.execute<{ id: string }>(sql`
        INSERT INTO users (email, first_name, status, onboarding_step)
        VALUES (${`billing.${crypto.randomUUID().slice(0, 8)}@example.test`}, 'Synthetic',
                'active', 10)
        RETURNING id::text AS id`);
      const [restriction] = await tx.execute<{ id: string }>(sql`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, ends_at)
        VALUES (${user!.id}::uuid, 'suspended', 'moderator', 'harassment',
                now() + interval '400 days')
        RETURNING id::text AS id`);
      const base = {
        userId: user!.id,
        reason: 'suspension_overturned',
        restrictionId: restriction!.id,
      };
      const written = await tx
        .insert(billingCredits)
        .values([
          { ...base, days: 366 },
          { ...base, days: 34, part: 2 },
        ])
        .returning({ part: billingCredits.part, days: billingCredits.days });
      const again = await tx
        .insert(billingCredits)
        .values({ ...base, days: 366 })
        .onConflictDoNothing()
        .returning({ id: billingCredits.id });
      return { written, again: again.length };
    });
    expect(outcome).toEqual({
      written: [
        { part: 1, days: 366 },
        { part: 2, days: 34 },
      ],
      again: 0,
    });
  });
});

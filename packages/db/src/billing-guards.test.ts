import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// MOD-10's API gate (P-0818): the two rules the database enforces itself, proved on the guards.
// Rule 14: every admin refund above `billing.refund_approval_threshold_usd_cents` (seeded 0, so
// every one) needs an approved billing.refund approval decided by another admin; a system refund
// does not (refund_approval_guard(), baseline). Rule 22: no offer goes live while the
// `offers.enabled` flag is off (offer_campaign_guard(), baseline; OD-01). Fixtures are committed
// by the owner and removed at the end; each attempt runs in a transaction that is rolled back.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 2, onnotice: () => {} });
const users: string[] = [];
const admins: string[] = [];

afterAll(async () => {
  if (users.length > 0) {
    await owner`DELETE FROM transactions WHERE user_id = ANY(${users}::uuid[])`;
    await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
  }
  if (admins.length > 0) await owner`DELETE FROM admin_users WHERE id = ANY(${admins}::uuid[])`;
  await owner.end();
});

class Rollback extends Error {}

/** Runs `fn` in a transaction that is rolled back: its value, or the error's SQLSTATE. */
const attempt = async <T>(fn: (tx: postgres.TransactionSql) => PromiseLike<T>) => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) return (error as { code?: string }).code ?? String(error);
  }
  return value as T;
};

/** A paid transaction of 250 cents, of a new member. */
const paid = async () => {
  const user = crypto.randomUUID();
  await owner`
    INSERT INTO users (id, email, first_name, status, onboarding_step)
    VALUES (${user}, ${`bg-${user}@example.invalid`}, 'Test', 'active', 10)`;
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
            ${`bg:${ref}`}, 'purchase', 'succeeded', 250, 'card', 'sandbox')
    RETURNING id::text AS id`;
  return row!.id;
};

const admin = async () => {
  const tag = crypto.randomUUID();
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`bg-${tag}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  admins.push(row!.id);
  return row!.id;
};

/** A billing.refund approval for the transaction, requested by `by`, in `status`, decided by `decider`. */
const approval = (
  tx: postgres.TransactionSql,
  transactionId: string,
  by: string,
  decider: string | null,
  status = 'approved',
) =>
  tx<{ id: string }[]>`
    INSERT INTO admin_approvals (permission_key, action, target_type, target_id, reason,
                                 requested_by, status, decided_by, decided_at)
    VALUES ('billing.refund', 'refund', 'transactions', ${transactionId}, 'Synthetic refund proof',
            ${by}::uuid, ${status}, ${decider}::uuid, ${decider ? new Date() : null})
    RETURNING id::text AS id`;

const adminRefund = (
  tx: postgres.TransactionSql,
  transactionId: string,
  adminId: string,
  approvalId: string | null,
) =>
  tx`
    INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by, admin_id,
                         approval_id, idempotency_key)
    VALUES (${transactionId}::uuid, 100, 'service_issue', 'pending', 'admin', ${adminId}::uuid,
            ${approvalId}::uuid, ${`bg:${crypto.randomUUID()}`})
    RETURNING id::text AS id`;

describe.skipIf(!ready)("MOD-10's guards in the database (P-0818)", () => {
  test('rule 14: an admin refund needs a second admin’s approval; the requester’s own is refused; a system refund is not gated; the threshold is 0', async () => {
    const tx = await paid();
    const asker = await admin();
    const other = await admin();
    const [threshold] = await owner<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = 'billing.refund_approval_threshold_usd_cents'`;
    expect(threshold!.value).toBe(0);
    expect(await attempt((t) => adminRefund(t, tx, asker, null))).toBe('42501');
    // Approved by the admin who issues the refund: refused (four eyes).
    expect(
      await attempt(async (t) => {
        const [own] = await approval(t, tx, other, asker);
        return adminRefund(t, tx, asker, own!.id);
      }),
    ).toBe('42501');
    // Still pending: refused.
    expect(
      await attempt(async (t) => {
        const [waiting] = await approval(t, tx, asker, null, 'pending');
        return adminRefund(t, tx, asker, waiting!.id);
      }),
    ).toBe('42501');
    // Approved by another admin: taken, and the approval is spent.
    const spent = await attempt(async (t) => {
      const [ok] = await approval(t, tx, asker, other);
      await adminRefund(t, tx, asker, ok!.id);
      const [row] = await t<{ status: string }[]>`
        SELECT status FROM admin_approvals WHERE id = ${ok!.id}::uuid`;
      return row!.status;
    });
    expect(spent).toBe('executed');
    // A system refund (a refused badge, a store mirror) needs none.
    const system = await attempt(
      (t) => t`
        INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by,
                             idempotency_key)
        VALUES (${tx}::uuid, 100, 'service_issue', 'pending', 'system', ${`bg:${crypto.randomUUID()}`})
        RETURNING id::text AS id`,
    );
    expect(Array.isArray(system)).toBe(true);
  });

  test('rule 22: no offer goes live while offers.enabled is off, on insert or on update', async () => {
    const [flag] = await owner<{ enabled: boolean }[]>`
      SELECT enabled FROM feature_flags WHERE key = 'offers.enabled'`;
    expect(flag!.enabled).toBe(false);
    const campaign = (t: postgres.TransactionSql, status: string) =>
      t<{ id: string }[]>`
        INSERT INTO offer_campaigns (slug, name, type, starts_at, ends_at, status)
        VALUES (${`bg-${crypto.randomUUID().slice(0, 8)}`}, '{"en":"Proof"}'::jsonb, 'fee_waiver',
                now(), now() + interval '7 days', ${status})
        RETURNING id::text AS id`;
    expect(await attempt((t) => campaign(t, 'live'))).toBe('42501');
    expect(
      await attempt(async (t) => {
        const [draft] = await campaign(t, 'draft');
        return t`UPDATE offer_campaigns SET status = 'live' WHERE id = ${draft!.id}::uuid`;
      }),
    ).toBe('42501');
    // With the flag on, the flag is no longer what refuses: the next check (published offer terms)
    // is, so the flag alone holds offers back.
    expect(
      await attempt(async (t) => {
        await t`UPDATE feature_flags SET enabled = true WHERE key = 'offers.enabled'`;
        return campaign(t, 'live');
      }),
    ).toBe('23514');
  });

  test('rule 19: payment_methods keeps a token reference only: no column for a card number or CVV; the last four refuse a full number', async () => {
    const columns = (
      await owner<{ name: string }[]>`
        SELECT column_name AS name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'payment_methods' ORDER BY column_name`
    ).map((c) => c.name);
    expect(columns).toContain('provider_token_ref');
    expect(columns.filter((c) => /pan|cvv|cvc|card_number|number|security_code/.test(c))).toEqual(
      [],
    );
    const user = crypto.randomUUID();
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`bg-${user}@example.invalid`}, 'Test', 'active', 10)`;
    users.push(user);
    expect(
      await attempt(
        (t) => t`
          INSERT INTO payment_methods (user_id, provider, provider_token_ref, card_last4)
          VALUES (${user}::uuid, 'flutterwave', 'flw-t-proof', '4242424242424242')`,
      ),
    ).toBe('23514');
  });
});

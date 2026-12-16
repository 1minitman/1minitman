import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import postgres from 'postgres';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { postgresRefundReads, registerBillingExecutors } from './index';

// MOD-10-API-08a (P-0519; rules 13–15; TRX-308) on PostgreSQL: an admin refund through the MOD-01
// approval engine, written by its executor only once a second admin approves (rule 14,
// `refund_approval_guard`); the system refund port; the refusals (rule 13 App Store, rule 15 the
// amount). The provider is asked by `billing.sync`, in the worker's tests. Rows this file makes are
// removed afterwards; admin rows stay, as in the other admin suites (the audit chain keeps them).

const url = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)('refunds on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  let access: AdminAccess;
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  let asker: { adminId: string; sessionId: string };
  let decider: { adminId: string; sessionId: string };

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `rf_${key}_${run.replace(/[0-9]/g, 'x')}`,
          name: `Test ${key}`,
          description: 'refund test',
        })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };
  const makeAdmin = async (label: string, roleId: string) => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Refund Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
      await tx.insert(adminMfaFactors).values({
        adminId: id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
    });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    return { adminId, sessionId: issued.sessionId };
  };
  const actor = (who: { adminId: string; sessionId: string }) => ({
    caller: { ip: '203.0.113.9', userAgent: 'refund-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  /** A paid transaction of a new member: provider, product and amount as given. */
  const paid = async (provider: string, product: string, cents: number) => {
    const user = crypto.randomUUID();
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`rf-${user}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(user);
    const [price] = await owner<{ id: string; product: number }[]>`
      SELECT pr.id::text AS id, p.id::int AS product FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = ${product} AND pr.provider = ${provider} AND pr.valid_to IS NULL LIMIT 1`;
    const ref = `rf.${crypto.randomUUID()}`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, ${provider},
              ${String(Math.floor(Math.random() * 1e9))}, ${`flutterwave:${ref}`}, 'purchase',
              'succeeded', ${cents}, ${provider === 'flutterwave' ? 'card' : 'store'}, 'sandbox')
      RETURNING id::text AS id`;
    return row!.id;
  };
  const refundsOf = async (transactionId: string) =>
    (
      await owner<
        {
          status: string;
          amount: number;
          initiated_by: string;
          admin_id: string | null;
          approval: boolean;
          access_action: string | null;
          handed_off: boolean;
        }[]
      >`
        SELECT r.status, r.amount_usd_cents::int AS amount, r.initiated_by::text AS initiated_by,
               r.admin_id::text AS admin_id, r.approval_id IS NOT NULL AS approval, r.access_action,
               EXISTS (SELECT 1 FROM webhook_events w WHERE w.event_id = 'refund:' || r.id::text) AS handed_off
          FROM refunds r WHERE r.transaction_id = ${transactionId}::uuid ORDER BY r.created_at`
    ).map((r) => ({ ...r }));

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    access = createAdminAccess({ appEnv: 'local', database });
    registerBillingExecutors(access.approvalRegistry);
    const asks = await role('asks', ['billing.read', 'billing.refund', 'billing.refund_large']);
    const decides = await role('decides', [
      'approvals.decide',
      'billing.read',
      'billing.refund',
      'billing.refund_large',
    ]);
    asker = await makeAdmin('asker', asks);
    decider = await makeAdmin('decider', decides);
  }, 60_000);

  afterAll(async () => {
    if (members.length > 0) {
      await owner`DELETE FROM webhook_events WHERE event_id IN
                    (SELECT 'refund:' || r.id::text FROM refunds r JOIN transactions t ON t.id = r.transaction_id
                      WHERE t.user_id = ANY(${members}::uuid[]))`;
      await owner`DELETE FROM refunds WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${members}::uuid[]))`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${members}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${members}::uuid[])`;
    }
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await owner.end();
    await database.close();
  });

  const ask = (transactionId: string, cents: number, extra: Record<string, unknown> = {}) =>
    access.approvals.request(actor(asker), {
      action: 'billing.refund.create',
      targetId: transactionId,
      change: { amount_usd_cents: cents, refund_reason: 'duplicate', ...extra },
      reason: 'a synthetic refund for the test',
    });

  test('an admin refund: asked, approved by another admin, requested once; the worker does the rest', async () => {
    const tx = await paid('flutterwave', 'premium_monthly', 250);
    const asked = await ask(tx, 100);
    expect(asked).toMatchObject({ ok: true });
    // Nothing is refunded, nor asked of the provider, before a second admin approves (rule 14).
    expect(await refundsOf(tx)).toEqual([]);
    const id = (asked as { approvalId: string }).approvalId;
    // The asker cannot approve their own request.
    expect(await access.approvals.approve(actor(asker), id, null)).toMatchObject({ ok: false });
    expect(await access.approvals.approve(actor(decider), id, null)).toMatchObject({ ok: true });
    expect(await refundsOf(tx)).toEqual([
      {
        status: 'pending',
        amount: 100,
        initiated_by: 'admin',
        admin_id: asker.adminId,
        approval: true,
        access_action: 'revoke_now',
        handed_off: true,
      },
    ]);
    const [approval] = await owner<{ status: string }[]>`
      SELECT status FROM admin_approvals WHERE id = ${id}::uuid`;
    expect(approval?.status).toBe('executed');
    // The reads.
    const reads = postgresRefundReads(database);
    const listed = await reads.list({ transactionId: tx });
    expect(
      listed.map((r) => [r.status, r.amount_usd_cents, r.public_ref.startsWith('RF-')]),
    ).toEqual([['pending', 100, true]]);
    expect((await reads.get(listed[0]!.id))?.approval_id).toBe(id);
    // Ours to process, not a refund the member asks Apple for (`store_guided`, the worker's port).
    expect(listed[0]?.store_guided).toBe(false);
    expect(await reads.get(crypto.randomUUID())).toBeNull();
    expect((await reads.list({ status: 'pending' })).some((r) => r.id === listed[0]!.id)).toBe(
      true,
    );
  });

  test('refusals: App Store (rule 13), more than remains (rule 15), an unknown transaction', async () => {
    const apple = await paid('app_store', 'premium_monthly', 250);
    expect(await ask(apple, 100)).toMatchObject({ ok: false, code: 'store_billed' });
    const web = await paid('flutterwave', 'premium_monthly', 250);
    expect(await ask(web, 251)).toMatchObject({ ok: false, code: 'validation' });
    expect(await ask(crypto.randomUUID(), 100)).toMatchObject({ ok: false, code: 'not_found' });
    expect(await refundsOf(apple)).toEqual([]);
  });

  test('rule 15 counts requests waiting: two approved requests cannot both pass', async () => {
    const tx = await paid('flutterwave', 'premium_monthly', 250);
    const first = await ask(tx, 200);
    const second = await ask(tx, 100);
    expect([first, second]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(
      await access.approvals.approve(
        actor(decider),
        (first as { approvalId: string }).approvalId,
        null,
      ),
    ).toMatchObject({ ok: true });
    // 200 is held by the first; 100 more would pass 250.
    expect(
      await access.approvals.approve(
        actor(decider),
        (second as { approvalId: string }).approvalId,
        null,
      ),
    ).toMatchObject({ ok: false });
    expect((await refundsOf(tx)).map((r) => r.amount)).toEqual([200]);
  });
});

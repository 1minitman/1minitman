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
  // P-0939: a third admin, so a retry is asked by someone other than the refund's first asker.
  let second: { adminId: string; sessionId: string };

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          // P-1230: digits map one-to-one (0-9 to g-p), so the key keeps the run's uniqueness.
          key: `rf_${key}_${run.replace(/[0-9]/g, (digit) => 'ghijklmnop'[Number(digit)]!)}`,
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
  const paid = async (
    provider: string,
    product: string,
    cents: number,
    /** P-1301: the payment kept for an admin with this code (`fulfilment_pending_at` set). */
    failure: string | null = null,
  ) => {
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
                                environment, failure_code, fulfilment_pending_at)
      VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, ${provider},
              ${String(Math.floor(Math.random() * 1e9))}, ${`flutterwave:${ref}`}, 'purchase',
              'succeeded', ${cents}, ${provider === 'flutterwave' ? 'card' : 'store'}, 'sandbox',
              ${failure}, ${failure ? new Date() : null}::timestamptz)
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
    second = await makeAdmin('second', decides);
  }, 60_000);

  afterAll(async () => {
    if (members.length > 0) {
      // P-0939: a retry's hand-off is `refund:<id>:<approval>`.
      await owner`DELETE FROM webhook_events w USING refunds r JOIN transactions t ON t.id = r.transaction_id
                    WHERE t.user_id = ANY(${members}::uuid[])
                      AND (w.event_id = 'refund:' || r.id::text OR w.event_id LIKE 'refund:' || r.id::text || ':%')`;
      await owner`DELETE FROM refunds WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${members}::uuid[]))`;
      // After the refunds: deleting an approval sets their approval_id to null, which the
      // four-eyes guard refuses.
      await owner`DELETE FROM admin_approvals WHERE action = 'billing.refund.retry'
                    AND target_id IN (SELECT id::text FROM transactions WHERE user_id = ANY(${members}::uuid[]))`;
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
    const listed = (await reads.list({ transactionId: tx })).items;
    expect(
      listed.map((r) => [r.status, r.amount_usd_cents, r.public_ref.startsWith('RF-')]),
    ).toEqual([['pending', 100, true]]);
    expect((await reads.get(listed[0]!.id))?.approval_id).toBe(id);
    // Ours to process, not a refund the member asks Apple for (`store_guided`, the worker's port).
    expect(listed[0]?.store_guided).toBe(false);
    expect(await reads.get(crypto.randomUUID())).toBeNull();
    expect(
      (await reads.list({ status: 'pending' })).items.some((r) => r.id === listed[0]!.id),
    ).toBe(true);
  });

  test('refusals: App Store (rule 13), more than remains (rule 15), an unknown transaction', async () => {
    const apple = await paid('app_store', 'premium_monthly', 250);
    expect(await ask(apple, 100)).toMatchObject({ ok: false, code: 'store_billed' });
    const web = await paid('flutterwave', 'premium_monthly', 250);
    expect(await ask(web, 251)).toMatchObject({ ok: false, code: 'validation' });
    expect(await ask(crypto.randomUUID(), 100)).toMatchObject({ ok: false, code: 'not_found' });
    expect(await refundsOf(apple)).toEqual([]);
  });

  test('P-1301: a renewal_unmatched payment is refused with renewal_unmatched_review until the admin confirms; then refunded as any other', async () => {
    const tx = await paid('flutterwave', 'premium_monthly', 250, 'renewal_unmatched');
    expect(await ask(tx, 250)).toMatchObject({ ok: false, code: 'renewal_unmatched_review' });
    expect(await ask(tx, 250, { confirm_unmatched_renewal: false })).toMatchObject({
      ok: false,
      code: 'renewal_unmatched_review',
    });
    expect(await refundsOf(tx)).toEqual([]);
    const asked = await ask(tx, 250, { confirm_unmatched_renewal: true });
    expect(asked).toMatchObject({ ok: true });
    // Re-checked on approval (the confirmation travels with the request): it executes.
    expect(
      await access.approvals.approve(
        actor(decider),
        (asked as { approvalId: string }).approvalId,
        null,
      ),
    ).toMatchObject({ ok: true });
    expect((await refundsOf(tx)).map((r) => [r.status, r.amount])).toEqual([['pending', 250]]);
  });

  test('P-1301 control: a payment kept for another reason (subscription_exists) is refunded without the confirmation', async () => {
    const tx = await paid('flutterwave', 'premium_monthly', 250, 'subscription_exists');
    const asked = await ask(tx, 250);
    expect(asked).toMatchObject({ ok: true });
    expect(
      await access.approvals.approve(
        actor(decider),
        (asked as { approvalId: string }).approvalId,
        null,
      ),
    ).toMatchObject({ ok: true });
    expect((await refundsOf(tx)).map((r) => r.status)).toEqual(['pending']);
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

  // P-0939 (TRX-714, GAP-MOD10-117): A20's columns, filters, keyset pages, and the retry.
  const approve = (approvalId: string) =>
    access.approvals.approve(actor(decider), approvalId, null);
  /** An admin refund approved, then failed at the provider (as billing.sync records it). */
  const failedRefund = async (cents = 100) => {
    const tx = await paid('flutterwave', 'premium_monthly', 250);
    const asked = (await ask(tx, cents)) as { approvalId: string };
    await approve(asked.approvalId);
    const [row] = await owner<{ id: string }[]>`
      UPDATE refunds SET status = 'failed', failure_message = 'provider_refused_400', attempts = 1,
             submitted_at = now(),
             completed_at = now()
       WHERE transaction_id = ${tx}::uuid RETURNING id::text AS id`;
    return { tx, id: row!.id, firstApproval: asked.approvalId };
  };
  const retry = (refundId: string, transactionId: string, by = asker) =>
    access.approvals.request(actor(by), {
      action: 'billing.refund.retry',
      targetId: transactionId,
      change: { refund_id: refundId },
      reason: 'the provider was down at the time',
    });

  test('P-0939 list: each row names its member, product and provider; filters combine; keyset pages', async () => {
    const reads = postgresRefundReads(database);
    const one = await failedRefund(100);
    const two = await failedRefund(150);
    const [member] = await owner<{ user_id: string }[]>`
      SELECT user_id::text AS user_id FROM transactions WHERE id = ${one.tx}::uuid`;
    const got = await reads.get(one.id);
    expect([got?.member, got?.product, got?.provider]).toEqual([
      { id: member!.user_id, nickname: null },
      'premium_monthly',
      'flutterwave',
    ]);
    const mine = (refund: { id: string }) => refund.id === one.id || refund.id === two.id;
    const filtered = await reads.list({
      reason: 'duplicate',
      provider: 'flutterwave',
      initiatedBy: 'admin',
      status: 'failed',
      amountMin: 120,
      amountMax: 150,
      createdFrom: new Date(Date.now() - 3_600_000).toISOString(),
      createdTo: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(filtered.items.filter(mine).map((r) => r.id)).toEqual([two.id]);
    expect([
      (await reads.list({ provider: 'google_play', status: 'failed' })).items.some(mine),
      (await reads.list({ initiatedBy: 'system', status: 'failed' })).items.some(mine),
      (await reads.list({ reason: 'goodwill', status: 'failed' })).items.some(mine),
      (await reads.list({ createdTo: new Date(Date.now() - 3_600_000).toISOString() })).items.some(
        mine,
      ),
    ]).toEqual([false, false, false, false]);
    // Keyset pages, newest first: page by page, every row once, in order.
    const pages: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i += 1) {
      const page = await reads.list(
        { status: 'failed' },
        { limit: 25, ...(cursor ? { cursor } : {}) },
      );
      pages.push(...page.items.map((r) => r.id));
      if (!page.has_more) {
        expect(page.next_cursor).toBeNull();
        break;
      }
      cursor = page.next_cursor ?? undefined;
    }
    expect(new Set(pages).size).toBe(pages.length);
    expect(pages.indexOf(two.id)).toBeLessThan(pages.indexOf(one.id));
    const all = (await reads.list({ status: 'failed' }, { limit: 100 })).items.map((r) => r.id);
    expect(pages.slice(0, all.length)).toEqual(all.slice(0, pages.length).slice(0, all.length));
  });

  test('P-0939 list (review of #911): created_to is exclusive, created_from inclusive; pages of 1 walk every row once and end without a cursor', async () => {
    const reads = postgresRefundReads(database);
    // Three refunds of an amount no other test uses, so a filter matches exactly these.
    const made = [];
    for (let i = 0; i < 3; i += 1) made.push(await failedRefund(117));
    const [edge] = await owner<{ at: string }[]>`
      SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
        FROM refunds WHERE id = ${made[0]!.id}::uuid`;
    const ours = { amountMin: 117, amountMax: 117 };
    const ids = async (f: object) => (await reads.list({ ...ours, ...f })).items.map((r) => r.id);
    expect([
      (await ids({ createdTo: edge!.at })).includes(made[0]!.id),
      (await ids({ createdFrom: edge!.at })).includes(made[0]!.id),
    ]).toEqual([false, true]);
    // Newest first, one a page: three pages, the last with nothing more.
    const pages: { ids: string[]; more: boolean; next: string | null }[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i += 1) {
      const page = await reads.list(ours, { limit: 1, ...(cursor ? { cursor } : {}) });
      pages.push({ ids: page.items.map((r) => r.id), more: page.has_more, next: page.next_cursor });
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    expect(pages.map((p) => [p.ids, p.more, p.next === null])).toEqual([
      [[made[2]!.id], true, false],
      [[made[1]!.id], true, false],
      [[made[0]!.id], false, true],
    ]);
  });

  test('P-0939 retry: a failed refund goes back to pending under a new approval by another admin, its history kept, asked of the provider again', async () => {
    const { tx, id, firstApproval } = await failedRefund();
    const asked = (await retry(id, tx, decider)) as { ok: boolean; approvalId: string };
    expect(asked.ok).toBe(true);
    // Nothing moves before the second admin approves (rule 14); the asker cannot approve it.
    const [waiting] = await owner<
      { status: string }[]
    >`SELECT status FROM refunds WHERE id = ${id}::uuid`;
    expect(waiting!.status).toBe('failed');
    expect(await access.approvals.approve(actor(decider), asked.approvalId, null)).toMatchObject({
      ok: false,
    });
    expect(await access.approvals.approve(actor(second), asked.approvalId, null)).toMatchObject({
      ok: true,
    });
    const [after] = await owner<
      {
        status: string;
        approval_id: string;
        admin_id: string;
        key: string;
        attempts: number;
        failure: string | null;
        completed: boolean;
        submitted: boolean;
        handoffs: string[];
        approval_status: string;
      }[]
    >`
      SELECT r.status, r.approval_id::text AS approval_id, r.admin_id::text AS admin_id,
             r.idempotency_key AS key, r.attempts::int AS attempts, r.failure_message AS failure,
             r.completed_at IS NOT NULL AS completed, r.submitted_at IS NOT NULL AS submitted,
             ARRAY(SELECT w.event_id FROM webhook_events w
                    WHERE w.event_id = 'refund:' || r.id::text OR w.event_id LIKE 'refund:' || r.id::text || ':%'
                    ORDER BY w.event_id) AS handoffs,
             (SELECT a.status FROM admin_approvals a WHERE a.id = ${asked.approvalId}::uuid) AS approval_status
        FROM refunds r WHERE r.id = ${id}::uuid`;
    expect({ ...after, handoffs: [...after!.handoffs] }).toEqual({
      status: 'pending',
      approval_id: asked.approvalId,
      // The retry's asker, not the refund's first one (review of #911).
      admin_id: decider.adminId,
      key: `approval:${asked.approvalId}`,
      attempts: 1,
      failure: 'provider_refused_400',
      completed: false,
      // Asked of the provider afresh, not looked up as the last attempt was.
      submitted: false,
      handoffs: [`refund:${id}`, `refund:${id}:${asked.approvalId}`],
      approval_status: 'executed',
    });
    expect(after!.approval_id).not.toBe(firstApproval);
    // No longer failed: a second retry is refused.
    expect(await retry(id, tx)).toMatchObject({ ok: false, code: 'illegal_state' });
  });

  test('P-0939 retry refusals: not failed, waiting for an admin, a retry already waiting (duplicate), and a refund changed before approval', async () => {
    const pending = await paid('flutterwave', 'premium_monthly', 250);
    await approve(((await ask(pending, 100)) as { approvalId: string }).approvalId);
    const [live] = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM refunds WHERE transaction_id = ${pending}::uuid`;
    expect(await retry(live!.id, pending)).toMatchObject({ ok: false, code: 'illegal_state' });

    const attended = await failedRefund();
    await owner`UPDATE refunds SET attention = 'provider_answer_lost' WHERE id = ${attended.id}::uuid`;
    expect(await retry(attended.id, attended.tx)).toMatchObject({
      ok: false,
      code: 'illegal_state',
    });

    const twice = await failedRefund();
    const first = (await retry(twice.id, twice.tx)) as { ok: boolean; approvalId: string };
    expect(first.ok).toBe(true);
    // The second request is undone, naming the one waiting.
    const second = await retry(twice.id, twice.tx).then(
      (result) => result,
      (error: { code?: string; details?: { detail?: string } }) => ({
        code: error.code,
        detail: error.details?.detail,
      }),
    );
    expect(second).toEqual({
      code: 'duplicate',
      detail: `A retry of this refund is waiting for approval: ${first.approvalId}.`,
    });
    const [waitingRetries] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_approvals
       WHERE action = 'billing.refund.retry' AND payload -> 'after' ->> 'refund_id' = ${twice.id}`;
    expect(waitingRetries!.n).toBe(1);

    // Changed while waiting (attention set by billing.sync): the approval is refused (rule 34).
    await owner`UPDATE refunds SET attention = 'provider_answer_lost' WHERE id = ${twice.id}::uuid`;
    expect(await approve(first.approvalId)).toMatchObject({
      ok: false,
      code: 'approval_target_changed',
    });
    const [still] = await owner<
      { status: string }[]
    >`SELECT status FROM refunds WHERE id = ${twice.id}::uuid`;
    expect(still!.status).toBe('failed');

    // Rule 15 again: once the rest of the payment is refunded, the failed 100 no longer fits.
    const capped = await failedRefund(100);
    await approve(((await ask(capped.tx, 250)) as { approvalId: string }).approvalId);
    expect(await retry(capped.id, capped.tx)).toMatchObject({ ok: false, code: 'validation' });
    // Another transaction's refund: not found.
    expect(await retry(capped.id, pending)).toMatchObject({ ok: false, code: 'not_found' });
  });
});

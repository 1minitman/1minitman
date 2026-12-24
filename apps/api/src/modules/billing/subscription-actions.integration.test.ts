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
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createAdminBillingStore, createAdminBillingWrites } from './index';
import { postgresWebCheckoutStore } from './infrastructure/web-checkout-store';

// P-0875 (TRX-077, TRX-650; GAP-MOD10-03; coordinator rulings of 23 Dec 2026): A19's actions on a
// web subscription on PostgreSQL, through the routes with a real admin session, each by its own
// path. Each is checked against the row and handed to `billing.sync` as one `webhook_events` row
// per request (202), audited `billing.subscription.<action>`; a store-billed plan, a state the
// action does not apply to, or another change still pending is 409 with no hand-off and no audit
// row. `billing.subscriptions` needs a fresh re-authentication. The worker's half is
// apps/worker/src/billing/web-billing-handoffs.integration.test.ts.

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url)('A19 subscription actions on PostgreSQL (P-0875)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  let manager: Who;
  let stale: Who;
  let reader: Who;
  let n = 0;
  const reason = 'the member asked support for this change';

  const makeAdmin = async (label: string, permissions: string[], reauth = true): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_subact_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A19 subscription actions test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `subact.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Finance',
          displayName: `Finance ${label}`,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx
        .insert(adminUserRoles)
        .values({ adminId: user!.id, roleId: role!.id, scopeKind: 'global' });
      await tx.insert(adminMfaFactors).values({
        adminId: user!.id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return user!.id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    // Sign-in sets `reauth_at`: a stale step-up is one a day old (the window is minutes).
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: reauth ? new Date() : new Date(Date.now() - 86_400_000) })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    manager = await makeAdmin('manager', ['billing.read', 'billing.subscriptions']);
    stale = await makeAdmin('stale', ['billing.read', 'billing.subscriptions'], false);
    reader = await makeAdmin('reader', ['billing.read']);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        adminBilling: createAdminBillingStore(database),
        adminBillingWrites: createAdminBillingWrites(database),
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
      if (members.length > 0) {
        await tx.execute(sql`DELETE FROM webhook_events WHERE provider = 'flutterwave'
                               AND payload -> 'data' ->> 'member_id' = ANY(${`{${members.join(',')}}`}::text[])`);
        await tx.execute(sql`DELETE FROM subscription_events WHERE subscription_id IN
                               (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}))`);
        await tx.execute(sql`DELETE FROM subscriptions WHERE user_id = ANY(${ids})`);
        await tx.execute(sql`DELETE FROM users WHERE id = ANY(${ids})`);
      }
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date() })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  const call = (who: Who, method: string, path: string, body: Json = { reason }) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((r) => r.action);
  const handOffsOf = async (sub: string) => [
    ...(await database.db.execute<{ event_id: string; status: string; payload: Json }>(sql`
      SELECT event_id, status, payload FROM webhook_events
       WHERE provider = 'flutterwave' AND payload -> 'data' ->> 'subscription_id' = ${sub}
       ORDER BY received_at, id`)),
  ];
  /** As `billing.sync` leaves a hand-off it applied, so the next action is not "pending". */
  const applied = (sub: string) =>
    database.db.execute(sql`
      UPDATE webhook_events SET status = 'processed', processed_at = now()
       WHERE provider = 'flutterwave' AND payload -> 'data' ->> 'subscription_id' = ${sub}`);

  /** A member with one subscription on `provider`, in the state given. */
  const subscription = async (
    over: {
      provider?: string;
      plan?: 'premium' | 'gold';
      status?: string;
      cancelAtPeriodEnd?: boolean;
      pausedReason?: string | null;
      ended?: boolean;
    } = {},
  ) => {
    n += 1;
    const [user] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email) VALUES (${`subact.${run}.${n}@example.test`}) RETURNING id::text AS id`);
    members.push(user!.id);
    const provider = over.provider ?? 'flutterwave';
    const plan = over.plan ?? 'gold';
    const [price] = await database.db.execute<{ id: string }>(sql`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = ${`${plan}_monthly`} AND pr.provider = ${provider}::payment_provider_t
       ORDER BY pr.version DESC LIMIT 1`);
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end,
                                 cancel_at_period_end, paused_at, paused_reason)
      VALUES (${user!.id}::uuid, ${plan}::plan_t, ${price!.id}::uuid,
              ${provider}::payment_provider_t, ${`${9000 + n}`},
              ${over.status ?? 'active'}::subscription_status_t, now() - interval '5 days',
              ${over.ended ? sql`now() - interval '1 hour'` : sql`now() + interval '25 days'`},
              ${over.cancelAtPeriodEnd ?? false},
              ${over.pausedReason ? sql`now()` : sql`NULL`}, ${over.pausedReason ?? null})
      RETURNING id::text AS id`);
    return row!.id;
  };

  test('cancel: a 202 hand-off for billing.sync, audited; the same plan again is pending (409)', async () => {
    const sub = await subscription();
    const res = await call(manager, 'POST', `/billing/subscriptions/${sub}/cancel`);
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await json(res);
    expect(body).toMatchObject({ subscription_id: sub, action: 'cancel', status: 'requested' });
    const [handOff] = await handOffsOf(sub);
    expect(handOff!.event_id).toMatch(new RegExp(`^admin_cancel:${sub}:`));
    expect(handOff!.status).toBe('received');
    expect(handOff!.payload).toEqual({
      source: 'cancel',
      data: {
        subscription_id: sub,
        member_id: expect.any(String),
        requested_by: `admin:${manager.adminId}`,
        reasons: ['admin_request'],
      },
    });
    expect(await auditOf(sub)).toEqual(['billing.subscription.cancel']);

    const pending = await call(manager, 'POST', `/billing/subscriptions/${sub}/pause`);
    expect(pending.status).toBe(409);
    expect((await json(pending)).detail).toContain('still being applied');
    expect(await handOffsOf(sub)).toHaveLength(1);
    expect(await auditOf(sub)).toEqual(['billing.subscription.cancel']);
  });

  test('a store-billed plan is the member’s to change in the store: 409 for every action', async () => {
    const sub = await subscription({ provider: 'app_store' });
    for (const res of [
      await call(manager, 'POST', `/billing/subscriptions/${sub}/cancel`),
      await call(manager, 'POST', `/billing/subscriptions/${sub}/resume`),
      await call(manager, 'POST', `/billing/subscriptions/${sub}/pause`),
      await call(manager, 'POST', `/billing/subscriptions/${sub}/unpause`),
      await call(manager, 'POST', `/billing/subscriptions/${sub}/change`, {
        reason,
        plan: 'premium',
      }),
    ]) {
      expect(res.status).toBe(409);
      expect((await json(res)).detail).toContain('billed by the store');
    }
    expect(await handOffsOf(sub)).toEqual([]);
    expect(await auditOf(sub)).toEqual([]);
  });

  test('change (Q2): a downgrade at the period end; an upgrade or the same plan is 409', async () => {
    const gold = await subscription();
    const down = await call(manager, 'POST', `/billing/subscriptions/${gold}/change`, {
      reason,
      plan: 'premium',
    });
    expect(down.status).toBe(202);
    const [handOff] = await handOffsOf(gold);
    expect(handOff!.payload).toMatchObject({ source: 'downgrade', data: { plan: 'premium' } });
    expect(await auditOf(gold)).toEqual(['billing.subscription.change']);

    const premium = await subscription({ plan: 'premium' });
    const up = await call(manager, 'POST', `/billing/subscriptions/${premium}/change`, {
      reason,
      plan: 'gold',
    });
    expect(up.status).toBe(409);
    expect((await json(up)).detail).toContain('upgrade');
    const same = await call(manager, 'POST', `/billing/subscriptions/${premium}/change`, {
      reason,
      plan: 'premium',
    });
    expect(same.status).toBe(409);
    // A cancel scheduled already: resume first.
    const cancelled = await subscription({ status: 'cancelled', cancelAtPeriodEnd: true });
    expect(
      (
        await call(manager, 'POST', `/billing/subscriptions/${cancelled}/change`, {
          reason,
          plan: 'premium',
        })
      ).status,
    ).toBe(409);
  });

  test('pause and unpause (Q3): an admin’s pause only; a suspension’s pause is MOD-05’s', async () => {
    const live = await subscription();
    expect((await call(manager, 'POST', `/billing/subscriptions/${live}/unpause`)).status).toBe(
      409,
    );
    expect((await call(manager, 'POST', `/billing/subscriptions/${live}/pause`)).status).toBe(202);
    const [pause] = await handOffsOf(live);
    expect(pause!.payload).toMatchObject({ source: 'pause', data: { paused_reason: 'admin' } });

    const suspended = await subscription({ status: 'paused', pausedReason: 'suspension' });
    const lift = await call(manager, 'POST', `/billing/subscriptions/${suspended}/unpause`);
    expect(lift.status).toBe(409);
    expect((await json(lift)).detail).toContain('suspension');
    expect((await call(manager, 'POST', `/billing/subscriptions/${suspended}/pause`)).status).toBe(
      409,
    );

    const adminPaused = await subscription({ status: 'paused', pausedReason: 'admin' });
    expect(
      (await call(manager, 'POST', `/billing/subscriptions/${adminPaused}/pause`)).status,
    ).toBe(409);
    expect(
      (await call(manager, 'POST', `/billing/subscriptions/${adminPaused}/unpause`)).status,
    ).toBe(202);
    const [unpause] = await handOffsOf(adminPaused);
    expect(unpause!.payload).toMatchObject({ source: 'resume', data: { paused_reason: 'admin' } });
    expect(await auditOf(adminPaused)).toEqual(['billing.subscription.unpause']);
  });

  test('resume (Q4): undoes a cancel before the period ends; nothing to undo, or ended, is 409', async () => {
    const cancelled = await subscription({ status: 'cancelled', cancelAtPeriodEnd: true });
    expect((await call(manager, 'POST', `/billing/subscriptions/${cancelled}/resume`)).status).toBe(
      202,
    );
    const [handOff] = await handOffsOf(cancelled);
    expect(handOff!.payload).toMatchObject({ source: 'uncancel' });
    expect(await auditOf(cancelled)).toEqual(['billing.subscription.resume']);
    await applied(cancelled);
    // Cancelling again: a cancel cannot repeat while one is scheduled.
    expect((await call(manager, 'POST', `/billing/subscriptions/${cancelled}/cancel`)).status).toBe(
      409,
    );

    const live = await subscription();
    expect((await call(manager, 'POST', `/billing/subscriptions/${live}/resume`)).status).toBe(409);
    const ended = await subscription({ status: 'cancelled', cancelAtPeriodEnd: true, ended: true });
    expect((await call(manager, 'POST', `/billing/subscriptions/${ended}/resume`)).status).toBe(
      409,
    );
  });

  test('#862 review: a cancel while one is scheduled, a resume on a paused plan, a change while a cancel or change is scheduled: 409 with nothing written', async () => {
    const refused = async (sub: string, res: Response, text: string) => {
      expect(res.status).toBe(409);
      const body = await json(res);
      expect(String(body.type)).toContain('illegal_state');
      expect(String(body.detail)).toContain(text);
      expect(await handOffsOf(sub)).toEqual([]);
      expect(await auditOf(sub)).toEqual([]);
    };
    // (1) Cancelling, with no downgrade waiting to become the cancel.
    const cancelling = await subscription({ cancelAtPeriodEnd: true });
    await refused(
      cancelling,
      await call(manager, 'POST', `/billing/subscriptions/${cancelling}/cancel`),
      'cancelled already',
    );
    // (2) Paused (by an admin) with a cancel scheduled: unpause first.
    const paused = await subscription({
      status: 'paused',
      pausedReason: 'admin',
      cancelAtPeriodEnd: true,
    });
    await refused(
      paused,
      await call(manager, 'POST', `/billing/subscriptions/${paused}/resume`),
      'unpause it instead',
    );
    // (3) A live plan with a cancel or change scheduled: resume first.
    const scheduled = await subscription({ cancelAtPeriodEnd: true });
    await refused(
      scheduled,
      await call(manager, 'POST', `/billing/subscriptions/${scheduled}/change`, {
        reason,
        plan: 'premium',
      }),
      'resume first',
    );
  });

  // The coordinator's finding (23 Dec 2026): before P-0875 a member's hand-off id was one per
  // subscription, so once an admin's resume undid a member's cancel, the member's next cancel
  // stored nothing. billing.sync's effect on the row is set here as it leaves it.
  const memberCancelsAgain = async (kind: 'cancel' | 'downgrade') => {
    const sub = await subscription();
    const [owner] = await database.db.execute<{ user_id: string }>(sql`
      SELECT user_id::text AS user_id FROM subscriptions WHERE id = ${sub}::uuid`);
    const store = postgresWebCheckoutStore(database);
    const ask = (requestKey: string) =>
      store.handOffChange(
        kind === 'cancel'
          ? { kind, subscriptionId: sub, memberId: owner!.user_id, reasons: ['cost'], requestKey }
          : { kind, subscriptionId: sub, memberId: owner!.user_id, plan: 'premium', requestKey },
      );
    await ask('member-1');
    await applied(sub);
    await database.db.execute(sql`
      UPDATE subscriptions
         SET cancel_at_period_end = true,
             status = ${kind === 'cancel' ? 'cancelled' : 'active'}::subscription_status_t,
             scheduled_plan_code = ${kind === 'cancel' ? null : 'premium'}::plan_t,
             scheduled_change_at = ${kind === 'cancel' ? sql`NULL` : sql`current_period_end`}
       WHERE id = ${sub}::uuid`);
    expect((await call(manager, 'POST', `/billing/subscriptions/${sub}/resume`)).status).toBe(202);
    await applied(sub);
    await database.db.execute(sql`
      UPDATE subscriptions
         SET cancel_at_period_end = false, status = 'active', scheduled_plan_code = NULL,
             scheduled_change_at = NULL
       WHERE id = ${sub}::uuid`);
    await ask('member-2');
    // A retry of the second request stores nothing new.
    await ask('member-2');
    return (await handOffsOf(sub)).map((h) => h.event_id);
  };

  test('a member cancels, an admin resumes, the member cancels again: the second cancel is stored', async () => {
    const ids = await memberCancelsAgain('cancel');
    expect(ids).toHaveLength(3);
    expect(ids.filter((id) => id.startsWith('cancel:'))).toEqual([
      expect.stringMatching(/:member-1$/),
      expect.stringMatching(/:member-2$/),
    ]);
  });

  test('a member downgrades, an admin resumes, the member downgrades again: the second is stored', async () => {
    const ids = await memberCancelsAgain('downgrade');
    expect(ids.filter((id) => id.startsWith('downgrade:'))).toEqual([
      expect.stringMatching(/:member-1$/),
      expect.stringMatching(/:member-2$/),
    ]);
  });

  test('billing.subscriptions with a fresh re-authentication; an unknown plan is 404', async () => {
    const sub = await subscription();
    const read = await call(reader, 'POST', `/billing/subscriptions/${sub}/cancel`);
    expect(read.status).toBe(403);
    const old = await call(stale, 'POST', `/billing/subscriptions/${sub}/cancel`);
    expect(old.status).toBe(403);
    expect(String((await json(old)).type)).toContain('reauth_required');
    expect(
      (await call(manager, 'POST', `/billing/subscriptions/${crypto.randomUUID()}/cancel`)).status,
    ).toBe(404);
    const noReason = await call(manager, 'POST', `/billing/subscriptions/${sub}/cancel`, {});
    expect(noReason.status).toBe(422);
    expect(await handOffsOf(sub)).toEqual([]);
    expect(await auditOf(sub)).toEqual([]);
  });

  test('the reads say why a plan is paused, so A19 offers Unpause only for an admin’s (P-0912)', async () => {
    const read = (path: string) =>
      app.request(`/admin/v1${path}`, {
        headers: { cookie: reader.cookie, 'cf-connecting-ip': '203.0.113.9' },
      });
    const cases = [
      [await subscription({ status: 'paused', pausedReason: 'admin' }), 'admin'],
      [await subscription({ status: 'paused', pausedReason: 'suspension' }), 'suspension'],
      [await subscription(), null],
    ] as const;
    for (const [sub, why] of cases) {
      const detail = await read(`/billing/subscriptions/${sub}`);
      expect(detail.status).toBe(200);
      expect(((await json(detail)).subscription as Json).paused_reason).toBe(why);
      const member = (
        (await database.db.execute<{ user_id: string }>(sql`
        SELECT user_id::text AS user_id FROM subscriptions WHERE id = ${sub}::uuid`)) as {
          user_id: string;
        }[]
      )[0]!.user_id;
      const list = await read(`/billing/subscriptions?user_id=${member}`);
      expect(list.status).toBe(200);
      const items = (await json(list)).items as Json[];
      expect(items.map((item) => [item.id, item.paused_reason])).toEqual([[sub, why]]);
    }
  });
});

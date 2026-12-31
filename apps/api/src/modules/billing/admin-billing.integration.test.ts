import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AdminPriceCreateSchema } from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import type { ObjectRef, ObjectStorage } from '../../platform/storage';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { billingExportExecutor } from './infrastructure/billing-exports';
import {
  createAdminBillingStore,
  createAdminBillingWrites,
  createPayouts,
  matrixUpdateExecutor,
  priceCreateExecutor,
  registerBillingChangeExecutors,
  resyncEventId,
} from './index';

// MOD-10-API-10a (P-0523; [ADM A19], [ADM A21], [ADM A22], [ADM A23]; TRX-311) on PostgreSQL,
// through the routes with a real admin session. Every billing row is synthetic and this run's own,
// read back by id or by its member; the audit log is append-only, so its rows stay.

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string; sessionId: string };
type Json = Record<string, unknown>;

describe.skipIf(!url)('admin billing reads on PostgreSQL (MOD-10-API-10a)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let bare: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  const webhooks: string[] = [];
  const runs: string[] = [];
  const signed: ObjectRef[] = [];
  let finance: Who;
  let analyst: Who;
  let outsider: Who;
  let ops: Who;
  let reconciler: Who;
  let pricer: Who;
  let approver: Who;
  let exporter: Who;
  let exportApprover: Who;
  let countryExporter: Who;
  let revenueAnalyst: Who;
  let payoutImporter: Who;
  let n = 0;

  const makeAdmin = async (
    label: string,
    permissions: string[],
    scope: { kind: 'global' } | { kind: 'country'; value: string } = { kind: 'global' },
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_bill_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A19 test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
      }
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `bill.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Finance',
          displayName: `Finance ${label}`,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId: role!.id,
        scopeKind: scope.kind,
        ...(scope.kind === 'country' ? { scopeValue: scope.value } : {}),
      });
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
    // A21 changes need a recent re-authentication (plans.manage).
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    return {
      adminId,
      sessionId: issued.sessionId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  const storage = {
    presignDownload: (ref: ObjectRef) => {
      signed.push(ref);
      return {
        url: 'https://r2.test.invalid/receipt',
        expiresAt: new Date('2027-01-01T00:05:00Z'),
      };
    },
  } as unknown as ObjectStorage;

  const makeApp = (withBilling: boolean) => {
    const base = testAppDeps();
    return createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        ...(withBilling
          ? {
              adminBilling: createAdminBillingStore(database),
              adminBillingWrites: createAdminBillingWrites(database),
              payouts: createPayouts(database),
              invoiceStorage: { storage, bucket: 'exports' as const },
            }
          : {}),
      },
    });
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerBillingChangeExecutors(access.approvalRegistry);
    finance = await makeAdmin('finance', ['billing.read']);
    analyst = await makeAdmin('analyst', ['analytics.read', 'offers.read', 'offers.publish']);
    outsider = await makeAdmin('outsider', ['media.moderate']);
    ops = await makeAdmin('ops', ['billing.read', 'billing.webhooks_replay']);
    reconciler = await makeAdmin('reconciler', ['billing.reconcile']);
    pricer = await makeAdmin('pricer', ['billing.read', 'plans.manage']);
    approver = await makeAdmin('approver', ['billing.read', 'plans.manage', 'approvals.decide']);
    exporter = await makeAdmin('exporter', ['billing.read', 'billing.export']);
    exportApprover = await makeAdmin('exapprover', [
      'billing.read',
      'billing.export',
      'approvals.decide',
    ]);
    // P-0529: billing.export held only through a country-scope grant (with users.read, which
    // that scope allows): billing has no country scope, so it never counts.
    countryExporter = await makeAdmin('ngexporter', ['users.read', 'billing.export'], {
      kind: 'country',
      value: 'NG',
    });
    revenueAnalyst = await makeAdmin('revanalyst', ['analytics.read', 'analytics.export']);
    payoutImporter = await makeAdmin('payimport', ['billing.read', 'billing.payouts.import']);
    app = makeApp(true);
    bare = makeApp(false);
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
      if (members.length > 0) {
        await tx.execute(sql`DELETE FROM invoices WHERE user_id = ANY(${ids})`);
        await tx.execute(sql`DELETE FROM subscription_events WHERE subscription_id IN
                               (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}))`);
        await tx.execute(sql`DELETE FROM trials WHERE user_id = ANY(${ids})`);
        await tx.execute(sql`DELETE FROM transactions WHERE user_id = ANY(${ids})`);
        await tx.execute(sql`DELETE FROM subscriptions WHERE user_id = ANY(${ids})`);
        await tx.execute(sql`DELETE FROM users WHERE id = ANY(${ids})`);
      }
      if (runs.length > 0) {
        await tx.execute(
          sql`DELETE FROM reconciliation_runs WHERE id = ANY(${`{${runs.join(',')}}`}::uuid[])`,
        );
      }
      if (members.length > 0) {
        await tx.execute(sql`DELETE FROM webhook_events
                              WHERE provider = 'revenuecat'
                                AND event_id LIKE ANY(${`{${members.map((m) => `restore:${m}:%`).join(',')}}`}::text[])`);
      }
      if (webhooks.length > 0) {
        await tx.execute(
          sql`DELETE FROM webhook_events WHERE id = ANY(${`{${webhooks.join(',')}}`}::uuid[])`,
        );
      }
      // P-0876: this run's payouts (their ids carry the run).
      await tx.execute(sql`DELETE FROM payouts WHERE provider_payout_id LIKE ${`po-${run}-%`}`);
      // P-0529: queued exports go, so no later worker suite claims them.
      await tx.execute(sql`DELETE FROM admin_exports
                            WHERE requested_by = ANY(${`{${admins.join(',')}}`}::uuid[])`);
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

  const call = (who: Who, method: string, path: string, on = app) =>
    on.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
      },
    });
  const get = async (who: Who, path: string, on = app) => {
    const res = await call(who, 'GET', path, on);
    return {
      status: res.status,
      cache: res.headers.get('cache-control'),
      body: (await res.json()) as Json,
    };
  };
  const reasonOf = (body: Json) => String(body.type).split(':').pop();
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((r) => r.action);

  const member = async () => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email) VALUES (${`bill.${run}.${n}@example.test`}) RETURNING id::text AS id`);
    members.push(row!.id);
    return row!.id;
  };
  const priceOf = async (product: string, provider: string) => {
    const [row] = await database.db.execute<{ id: string; product_id: number }>(sql`
      SELECT pr.id::text AS id, pr.product_id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = ${product} AND pr.provider = ${provider}::payment_provider_t
       ORDER BY pr.version DESC LIMIT 1`);
    return row!;
  };
  const subscription = async (user: string, provider = 'flutterwave') => {
    const p = await priceOf('gold_monthly', provider);
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${user}::uuid, 'gold', ${p.id}::uuid, ${provider}::payment_provider_t,
              ${`sub-${run}-${n}`}, 'active', now() - interval '5 days', now() + interval '25 days')
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO subscription_events (subscription_id, event, to_plan, occurred_at)
      VALUES (${row!.id}::uuid, 'created', 'gold', now() - interval '5 days')`);
    return row!.id;
  };
  const payment = async (
    user: string,
    over: {
      product?: string;
      provider?: string;
      subscription?: string;
      failure?: string;
      pending?: boolean;
      environment?: string;
      kind?: string;
    } = {},
  ) => {
    n += 1;
    const provider = over.provider ?? 'flutterwave';
    const p = await priceOf(over.product ?? 'gold_monthly', provider);
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO transactions (user_id, subscription_id, product_id, price_id, provider,
                                provider_transaction_id, idempotency_key, kind, status,
                                amount_usd_cents, payment_method, failure_code,
                                fulfilment_pending_at, environment, occurred_at)
      VALUES (${user}::uuid, ${over.subscription ?? null}::uuid, ${p.product_id}, ${p.id}::uuid,
              ${provider}::payment_provider_t, ${`txn-${run}-${n}`}, ${`k-${run}-${n}`}, ${over.kind ?? 'purchase'}::transaction_kind_t,
              'succeeded', 975, ${provider === 'flutterwave' ? 'card' : 'store'}::pay_method_t,
              ${over.failure ?? null}, ${over.pending ? sql`now() - make_interval(mins => ${n})` : sql`NULL`},
              ${over.environment ?? 'production'}, now() + make_interval(secs => ${n}))
      RETURNING id::text AS id`);
    return row!.id;
  };
  const invoice = async (user: string, transaction: string, rendered: boolean) => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO invoices (user_id, transaction_id, number, line_description, subtotal_usd_cents,
                            total_usd_cents, billed_via, pdf_storage_key)
      VALUES (${user}::uuid, ${transaction}::uuid, ${`1MM-2026-R${String(Date.now()).slice(-6)}${n}`},
              'Gold, one month', 975, 975, 'flutterwave',
              ${rendered ? `invoices/${run}/${n}.pdf` : null})
      RETURNING id::text AS id`);
    return row!.id;
  };

  test('A19 lists: subscriptions, transactions, receipts and webhooks, newest first, never cached', async () => {
    const user = await member();
    const sub = await subscription(user);
    const older = await payment(user, { subscription: sub });
    const newer = await payment(user, { subscription: sub, environment: 'sandbox' });
    await invoice(user, older, true);
    const subs = await get(finance, `/billing/subscriptions?user_id=${user}`);
    expect(subs.status).toBe(200);
    expect(subs.cache).toBe('no-store');
    expect((subs.body.items as Json[]).map((s) => s.id)).toEqual([sub]);
    expect((subs.body.items as Json[])[0]).toMatchObject({
      plan: 'gold',
      provider: 'flutterwave',
      environment: 'production',
      provider_subscription_id: expect.stringMatching(/^sub-/),
    });
    const money = await get(finance, `/billing/transactions?user_id=${user}`);
    // Newest first; the sandbox row is shown and labelled.
    expect((money.body.items as Json[]).map((t) => [t.id, t.environment])).toEqual([
      [newer, 'sandbox'],
      [older, 'production'],
    ]);
    const receipts = await get(finance, `/billing/invoices?user_id=${user}`);
    expect((receipts.body.items as Json[]).map((i) => [i.transaction_id, i.rendered])).toEqual([
      [older, true],
    ]);
    const event = await webhook({ permanent: true });
    const [other] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status)
      VALUES ('resend', ${`ab-${run}-${crypto.randomUUID()}`}, 'email.bounced', true, '{}'::jsonb, 'failed')
      RETURNING id::text AS id`);
    webhooks.push(other!.id);
    // Billing events only: another provider's event is never listed.
    const all: Json[] = [];
    let cursor: string | null = null;
    do {
      const page: { body: Json } = await get(
        finance,
        `/billing/webhooks?status=failed&limit=100${cursor ? `&cursor=${cursor}` : ''}`,
      );
      all.push(...(page.body.items as Json[]));
      cursor = page.body.next_cursor as string | null;
    } while (cursor);
    expect(all.some((e) => e.id === other!.id)).toBe(false);
    expect(all.some((e) => e.id === event)).toBe(true);
    const events = await get(
      finance,
      '/billing/webhooks?provider=revenuecat&status=failed&limit=100',
    );
    expect((events.body.items as Json[]).find((e) => e.id === event)).toMatchObject({
      status: 'failed',
      last_error: 'unknown_member',
      permanent: true,
    });
  });

  // P-1042 (TRX-818): a list filtered to one member is their billing history: each writes one
  // `member.view` naming that member; an unfiltered list writes none.
  test('P-1042: billing lists filtered by user_id write member.view naming the member', async () => {
    const user = await member();
    const sub = await subscription(user);
    await payment(user, { subscription: sub });
    const views = async (who: string) =>
      (
        await database.db.execute<{ action: string; target_type: string; permission_key: string }>(
          sql`SELECT action, target_type, permission_key FROM admin_audit_log
               WHERE target_id = ${who} AND action = 'member.view' ORDER BY id`,
        )
      ).map((r) => ({ ...r }));
    const row = { action: 'member.view', target_type: 'users', permission_key: 'billing.read' };
    const lists = [
      '/billing/subscriptions',
      '/billing/transactions',
      '/billing/invoices',
      '/trials',
    ];
    for (const [i, path] of lists.entries()) {
      const res = await get(finance, `${path}?user_id=${user}`);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      expect(await views(user)).toEqual(Array.from({ length: i + 1 }, () => row));
    }
    // Unfiltered: no member is named, so no row.
    const count = async () =>
      (
        await database.db.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'member.view'`,
        )
      )[0]!.n;
    const before = await count();
    for (const path of lists) expect((await get(finance, path)).status).toBe(200);
    expect(await count()).toBe(before);
  });

  const webhook = async (over: { permanent?: boolean } = {}) => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status,
                                  attempts, attempt_log)
      VALUES ('revenuecat', ${`ab-${run}-${crypto.randomUUID()}`}, 'RENEWAL', true,
              ${JSON.stringify({
                event: {
                  type: 'RENEWAL',
                  app_user_id: 'synthetic',
                  price: 9.75,
                  original_app_user_id: '$RCAnonymousID:synthetic',
                  aliases: ['synthetic-alias'],
                },
                data: {
                  tx_ref: 'synthetic-ref',
                  amount: 9.75,
                  currency: 'USD',
                  device_fingerprint: 'synthetic-fingerprint',
                  ad_id: 'synthetic-ad-id',
                  customer: {
                    email: 'synthetic@example.test',
                    phone_number: '+2340000000',
                    name: 'Synthetic Person',
                  },
                  card: {
                    first_6digits: '539983',
                    last_4digits: '4242',
                    type: 'MASTERCARD',
                    token: 'x'.repeat(8),
                    expiry: '09/32',
                  },
                  ip: '203.0.113.7',
                  contacts: [{ email: 'second@example.test', role: 'billing' }],
                  subscriber_attributes: {
                    $email: { value: 'synthetic@example.test' },
                    $displayName: { value: 'Syn' },
                    $idfa: { value: 'idfa-synthetic' },
                    $idfv: { value: 'idfv-synthetic' },
                    $gpsAdId: { value: 'gps-synthetic' },
                    $androidId: { value: 'android-synthetic' },
                    $ip: { value: '203.0.113.8' },
                    $fcmTokens: { value: 'synthetic-push-token' },
                    $amazonAdId: { value: 'synthetic-amazon-ad-id' },
                  },
                },
              })}::text::jsonb,
              'failed', 1,
              ${JSON.stringify([{ at: new Date().toISOString(), error: 'unknown_member', ...(over.permanent ? { permanent: true } : {}) }])}::text::jsonb)
      RETURNING id::text AS id`);
    webhooks.push(row!.id);
    return row!.id;
  };

  test('A19 detail reads: each writes exactly one view row; an unknown id is 404 and writes none', async () => {
    const user = await member();
    const sub = await subscription(user);
    const paid = await payment(user, { subscription: sub });
    const receipt = await invoice(user, paid, false);
    const event = await webhook();

    const one = await get(finance, `/billing/subscriptions/${sub}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      subscription: { id: sub },
      events: [{ event: 'created', to_plan: 'gold' }],
      transactions: [{ id: paid }],
      trial: null,
    });
    expect(await auditOf(sub)).toEqual(['billing.subscription.view']);

    const money = await get(finance, `/billing/transactions/${paid}`);
    expect(money.body).toMatchObject({
      transaction: { id: paid },
      invoice: { id: receipt, rendered: false },
      refunds: [],
    });
    expect(await auditOf(paid)).toEqual(['billing.transaction.view']);

    const hook = await get(finance, `/billing/webhooks/${event}`);
    expect(hook.body).toMatchObject({
      webhook: { id: event },
      // P-1042 (TRX-818): an allow-list. Known-safe identifiers, types and amounts stay; every
      // other key, an unknown one included (a device fingerprint, an ad id, push tokens, aliases),
      // is masked whole.
      payload: {
        event: {
          type: 'RENEWAL',
          app_user_id: 'synthetic',
          price: 9.75,
          original_app_user_id: '[masked]',
          aliases: '[masked]',
        },
        data: {
          tx_ref: 'synthetic-ref',
          amount: 9.75,
          currency: 'USD',
          device_fingerprint: '[masked]',
          ad_id: '[masked]',
          customer: { email: '[masked]', phone_number: '[masked]', name: '[masked]' },
          card: {
            first_6digits: '[masked]',
            last_4digits: '[masked]',
            type: 'MASTERCARD',
            token: '[masked]',
            expiry: '[masked]',
          },
          ip: '[masked]',
          contacts: '[masked]',
          subscriber_attributes: '[masked]',
        },
      },
      attempt_log: [{ error: 'unknown_member' }],
    });
    expect(await auditOf(event)).toEqual(['billing.webhook.view']);

    const unknown = crypto.randomUUID();
    for (const path of ['subscriptions', 'transactions', 'webhooks']) {
      const res = await get(finance, `/billing/${path}/${unknown}`);
      expect({ path, status: res.status, reason: reasonOf(res.body) }).toEqual({
        path,
        status: 404,
        reason: 'not_found',
      });
    }
    expect(await auditOf(unknown)).toEqual([]);
  });

  // P-1203 (TRX-977; GAP-MOD10-41): a store trial billing.sync flagged (TRX-300) shows in A19.
  test('P-1203: a flagged store trial shows on its subscription and its event; the list filters by it', async () => {
    // One live plan per member (uq_subs_one_live): a member each.
    const user = await member();
    const flagged = await subscription(user, 'app_store');
    const other = await member();
    const plain = await subscription(other, 'app_store');
    const flag = (id: string, value: string, minutesAgo: number) =>
      database.db.execute(sql`
        INSERT INTO subscription_events (subscription_id, event, to_plan, details, occurred_at)
        VALUES (${id}::uuid, 'trial_started', 'premium',
                ${JSON.stringify({ store: 'app_store', environment: 'production', type: 'INITIAL_PURCHASE', trial_flag: value })}::jsonb,
                now() - make_interval(mins => ${minutesAgo}))`);
    // Flagged twice (billing.sync flags each trial event while no trials row exists): the latest wins.
    await flag(flagged, 'trial_already_used', 30);
    await flag(flagged, 'identity_unavailable', 10);

    type Page = { items: { id: string; trial_flag: string | null }[] };
    const list = async (query = '', who = user) =>
      (await get(finance, `/billing/subscriptions?user_id=${who}${query}`)).body as Page;
    const byId = (page: Page) => new Map(page.items.map((item) => [item.id, item.trial_flag]));
    expect(byId(await list())).toEqual(new Map([[flagged, 'identity_unavailable']]));
    expect(byId(await list('', other))).toEqual(new Map([[plain, null]]));
    expect((await list('&trial_flag=any')).items.map((item) => item.id)).toEqual([flagged]);
    expect((await list('&trial_flag=any', other)).items).toEqual([]);
    expect((await list('&trial_flag=trial_already_used')).items.map((item) => item.id)).toEqual([
      flagged,
    ]);
    expect((await list('&trial_flag=identity_unavailable')).items.map((item) => item.id)).toEqual([
      flagged,
    ]);
    // Only the two flags are a filter.
    expect((await get(finance, `/billing/subscriptions?trial_flag=recorded`)).status).toBe(422);

    const detail = (await get(finance, `/billing/subscriptions/${flagged}`)).body as {
      subscription: { trial_flag: string | null };
      events: { event: string; trial_flag: string | null }[];
      trial: unknown;
    };
    expect(detail.subscription.trial_flag).toBe('identity_unavailable');
    expect(detail.events.map((e) => [e.event, e.trial_flag])).toEqual([
      ['created', null],
      ['trial_started', 'trial_already_used'],
      ['trial_started', 'identity_unavailable'],
    ]);
    // A flagged store trial has no trials row (record_store_trial inserts only a recorded one).
    expect(detail.trial).toBeNull();
    // Another value in the column is not passed on.
    await flag(plain, 'something_else', 5);
    expect(byId(await list('', other)).get(plain)).toBeNull();
    const unknown = (await get(finance, `/billing/subscriptions/${plain}`)).body as {
      events: { trial_flag: string | null }[];
    };
    expect(unknown.events.map((e) => e.trial_flag)).toEqual([null, null]);
  });

  test('P-1305 (GAP-MOD10-101): a store purchase flagged for review shows on its subscription and its event; the list filters by it', async () => {
    const user = await member();
    const flagged = await subscription(user, 'app_store');
    const other = await member();
    const plain = await subscription(other, 'app_store');
    // As billing.sync writes it on an unverified member's first store purchase.
    await database.db.execute(sql`
      INSERT INTO subscription_events (subscription_id, event, to_plan, details, occurred_at)
      VALUES (${flagged}::uuid, 'created', 'gold',
              ${JSON.stringify({ store: 'app_store', environment: 'production', type: 'INITIAL_PURCHASE', review_flag: 'verification_required' })}::jsonb,
              now() - interval '1 minute')`);
    type Page = { items: { id: string; review_flag: string | null; trial_flag: string | null }[] };
    const list = async (query = '', who = user) =>
      (await get(finance, `/billing/subscriptions?user_id=${who}${query}`)).body as Page;
    expect((await list()).items.map((i) => [i.id, i.review_flag, i.trial_flag])).toEqual([
      [flagged, 'verification_required', null],
    ]);
    expect((await list('', other)).items.map((i) => [i.id, i.review_flag])).toEqual([
      [plain, null],
    ]);
    expect((await list('&review_flag=any')).items.map((i) => i.id)).toEqual([flagged]);
    expect((await list('&review_flag=verification_required')).items.map((i) => i.id)).toEqual([
      flagged,
    ]);
    expect((await list('&review_flag=any', other)).items).toEqual([]);
    // Only the contract's flags are a filter.
    expect((await get(finance, `/billing/subscriptions?review_flag=recorded`)).status).toBe(422);
    const detail = (await get(finance, `/billing/subscriptions/${flagged}`)).body as {
      subscription: { review_flag: string | null };
      events: { event: string; review_flag: string | null }[];
    };
    expect(detail.subscription.review_flag).toBe('verification_required');
    expect(detail.events.map((e) => [e.event, e.review_flag])).toEqual([
      ['created', null],
      ['created', 'verification_required'],
    ]);
  });

  test('A19 pending fulfilment: each waiting payment with its cause and the refund form', async () => {
    const user = await member();
    const doubled = await payment(user, { pending: true, failure: 'subscription_exists' });
    const changed = await payment(user, { pending: true, failure: 'subscription_changed' });
    // P-1301: P-1297's charge on the member's own live plan, maybe a real renewal.
    const renewal = await payment(user, { pending: true, failure: 'renewal_unmatched' });
    const badge = await payment(user, {
      pending: true,
      product: 'black_badge',
      provider: 'google_play',
    });
    // A Black Badge row with a code A19 does not know is shown as `other`, never as a badge.
    const unknown = await payment(user, {
      pending: true,
      product: 'black_badge',
      provider: 'google_play',
      failure: 'provider_mismatch',
    });
    await payment(user); // settled: not listed
    const found: Json[] = [];
    let cursor: string | null = null;
    do {
      const page: { body: Json } = await get(
        finance,
        `/billing/pending-fulfilment?limit=100${cursor ? `&cursor=${cursor}` : ''}`,
      );
      found.push(...(page.body.items as Json[]));
      cursor = page.body.next_cursor as string | null;
    } while (cursor);
    const mine = found.filter((r) => (r.transaction as Json).user_id === user);
    expect(mine.map((r) => [(r.transaction as Json).id, r.cause, r.refund_path])).toEqual([
      [unknown, 'other', '/admin/v1/billing/refunds'],
      [badge, 'badge_unfulfilled', '/admin/v1/billing/refunds'],
      [renewal, 'renewal_unmatched', '/admin/v1/billing/refunds'],
      [changed, 'subscription_changed', '/admin/v1/billing/refunds'],
      [doubled, 'subscription_exists', '/admin/v1/billing/refunds'],
    ]);
    // P-1301 (TRX-1075): a possible renewal is looked into first; every row names its detail route.
    expect(mine.map((r) => [(r.transaction as Json).id, r.next_step, r.investigate_path])).toEqual(
      [unknown, badge, renewal, changed, doubled].map((id) => [
        id,
        id === renewal ? 'investigate' : 'refund',
        `/admin/v1/billing/transactions/${id}`,
      ]),
    );
    // The path is the transaction's own detail, which answers it.
    expect((await get(finance, `/billing/transactions/${renewal}`)).status).toBe(200);
  });

  test('A19 receipt link: a rendered receipt is signed; unrendered 409; no bucket 503', async () => {
    const user = await member();
    const rendered = await invoice(user, await payment(user), true);
    const waiting = await invoice(user, await payment(user), false);
    signed.length = 0;
    const link = await get(finance, `/billing/invoices/${rendered}/pdf`);
    expect(link.body).toEqual({
      url: 'https://r2.test.invalid/receipt',
      expires_at: '2027-01-01T00:05:00.000Z',
    });
    expect(signed).toEqual([{ bucket: 'exports', key: expect.stringMatching(/^invoices\//) }]);
    const early = await get(finance, `/billing/invoices/${waiting}/pdf`);
    expect([early.status, reasonOf(early.body)]).toEqual([409, 'not_rendered']);
    expect((await get(finance, `/billing/invoices/${crypto.randomUUID()}/pdf`)).status).toBe(404);
    expect((await get(finance, `/billing/invoices/${rendered}/pdf`, bare)).status).toBe(503);
  });

  /** P-1043 (TRX-819): each audit row of `targetId`, its action, target type and `after`. */
  const auditRowsOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string; target_type: string; after: unknown }>(sql`
        SELECT action, target_type, after FROM admin_audit_log WHERE target_id = ${targetId}
         ORDER BY id`)
    ).map((r) => ({ action: r.action, target_type: r.target_type, after: r.after }));

  test('P-1331 (TRX-030, GAP-STD15-02): a transaction carries its charged amount pre-formatted', async () => {
    const user = await member();
    const local = await payment(user);
    const plain = await payment(user);
    await database.db.execute(sql`
      UPDATE transactions SET charged_amount_minor = 1462500, charged_currency = 'NGN'
       WHERE id = ${local}::uuid`);
    expect((await get(finance, `/billing/transactions/${local}`)).body).toMatchObject({
      transaction: {
        charged_amount_minor: 1462500,
        charged_currency: 'NGN',
        charged_display: '14,625.00 NGN',
      },
    });
    expect((await get(finance, `/billing/transactions/${plain}`)).body).toMatchObject({
      transaction: { charged_amount_minor: null, charged_display: null },
    });
  });

  test('P-1043 (TRX-819): the subscription and transaction view rows name the member in after.member_id', async () => {
    const user = await member();
    const sub = await subscription(user);
    const paid = await payment(user, { subscription: sub });
    expect((await get(finance, `/billing/subscriptions/${sub}`)).status).toBe(200);
    expect((await get(finance, `/billing/transactions/${paid}`)).status).toBe(200);
    expect(await auditRowsOf(sub)).toEqual([
      {
        action: 'billing.subscription.view',
        target_type: 'subscriptions',
        after: { member_id: user },
      },
    ]);
    expect(await auditRowsOf(paid)).toEqual([
      {
        action: 'billing.transaction.view',
        target_type: 'transactions',
        after: { member_id: user },
      },
    ]);
  });

  test('P-1043 (TRX-819): the receipt link writes one billing.invoice.download row naming the invoice and the member; a refused link writes none', async () => {
    const user = await member();
    const rendered = await invoice(user, await payment(user), true);
    const waiting = await invoice(user, await payment(user), false);
    expect((await get(finance, `/billing/invoices/${rendered}/pdf`)).status).toBe(200);
    expect(await auditRowsOf(rendered)).toEqual([
      { action: 'billing.invoice.download', target_type: 'invoices', after: { member_id: user } },
    ]);
    // Unrendered (409), unknown (404) and no bucket (503): nothing written.
    expect((await get(finance, `/billing/invoices/${waiting}/pdf`)).status).toBe(409);
    const unknown = crypto.randomUUID();
    expect((await get(finance, `/billing/invoices/${unknown}/pdf`)).status).toBe(404);
    expect((await get(finance, `/billing/invoices/${rendered}/pdf`, bare)).status).toBe(503);
    expect(await auditRowsOf(waiting)).toEqual([]);
    expect(await auditRowsOf(unknown)).toEqual([]);
    expect(await auditRowsOf(rendered)).toHaveLength(1);
  });

  test('A19 drift and reconciliation: the drift list and a run with its differences', async () => {
    const drift = await get(finance, '/billing/drift');
    expect(drift.status).toBe(200);
    expect(Array.isArray(drift.body.items)).toBe(true);
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO reconciliation_runs (provider, range_from, range_to, status, matched, missing_ours,
                                       finished_at)
      VALUES ('flutterwave', now() - interval '1 day', now(), 'completed', 3, 1, now())
      RETURNING id::text AS id`);
    runs.push(row!.id);
    await database.db.execute(sql`
      INSERT INTO reconciliation_items (first_run_id, provider, kind, provider_transaction_id)
      VALUES (${row!.id}::uuid, 'flutterwave', 'missing_ours', ${`fw-${run}`})`);
    const list = await get(finance, '/billing/reconciliation?limit=100');
    expect((list.body.items as Json[]).find((r) => r.id === row!.id)).toMatchObject({
      matched: 3,
      missing_ours: 1,
      status: 'completed',
    });
    const one = await get(finance, `/billing/reconciliation/${row!.id}`);
    expect(one.body).toMatchObject({
      run: { id: row!.id },
      items: [{ kind: 'missing_ours', provider_transaction_id: `fw-${run}`, status: 'open' }],
    });
    expect((await get(finance, `/billing/reconciliation/${crypto.randomUUID()}`)).status).toBe(404);
  });

  test('A21: plans, current prices and every version, the matrix and trials', async () => {
    const plans = await get(finance, '/plans');
    expect((plans.body.items as Json[]).map((p) => p.code)).toEqual(['free', 'premium', 'gold']);
    const current = await get(finance, '/prices');
    const all = await get(finance, '/prices?history=true');
    const currentItems = current.body.items as Json[];
    expect(currentItems.length).toBeGreaterThan(0);
    expect(currentItems.every((p) => p.valid_to === null)).toBe(true);
    expect((all.body.items as Json[]).length).toBeGreaterThanOrEqual(currentItems.length);
    // P-1209: each row carries its product's plan (rule 12: only Premium has a trial).
    const planOf = new Map(currentItems.map((p) => [p.product, p.plan]));
    expect(planOf.get('premium_monthly')).toBe('premium');
    expect(planOf.get('gold_monthly')).toBe('gold');
    expect(planOf.get('black_badge')).toBeNull();
    expect(currentItems.every((p) => p.plan === planOf.get(p.product as string))).toBe(true);
    const matrix = await get(finance, '/entitlements/matrix');
    expect(matrix.body.version).toEqual(expect.any(Number));
    expect((matrix.body.entitlements as Json[]).length).toBeGreaterThan(0);
    expect(Object.keys(matrix.body.values as Json)).toContain('SUPER');
    const user = await member();
    const [trial] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO trials (user_id, identity_key_hash, provider, ends_at)
      VALUES (${user}::uuid, decode(md5(${user}) || md5(${run}), 'hex'), 'app_store', now() + interval '3 days')
      RETURNING id::text AS id`);
    const trials = await get(finance, `/trials?user_id=${user}`);
    expect((trials.body.items as Json[]).map((t) => [t.id, t.plan, t.provider])).toEqual([
      [trial!.id, 'premium', 'app_store'],
    ]);
  });

  test('A23 revenue: the daily view, or the ledger with sandbox rows', async () => {
    const user = await member();
    await payment(user, { environment: 'sandbox' });
    // A sandbox chargeback counts in the ledger's refunds column, beside the purchase.
    await payment(user, { environment: 'sandbox', kind: 'chargeback' });
    const today = new Date().toISOString().slice(0, 10);
    const view = await get(analyst, `/reports/revenue?from=${today}&to=${today}`);
    expect(view.status).toBe(200);
    expect(view.body.include_sandbox).toBe(false);
    const ledger = await get(
      analyst,
      `/reports/revenue?from=${today}&to=${today}&include_sandbox=true`,
    );
    const gold = (ledger.body.rows as Json[]).filter((r) => r.product === 'gold_monthly');
    expect(gold.length).toBeGreaterThan(0);
    expect(gold.some((r) => Number(r.refunds_usd_cents) >= 975)).toBe(true);
    const wide = await get(analyst, '/reports/revenue?from=2025-01-01&to=2026-12-31');
    expect(wide.status).toBe(422);
  });

  test('A22: offers are read-only; publishing is 409 offers_disabled and writes nothing', async () => {
    const offers = await get(analyst, '/offers');
    expect(offers.status).toBe(200);
    expect(offers.body.enabled).toBe(false);
    const target = crypto.randomUUID();
    const res = await call(analyst, 'POST', `/offers/${target}/publish`);
    expect(res.status).toBe(409);
    expect(reasonOf((await res.json()) as Json)).toBe('offers_disabled');
    expect(await auditOf(target)).toEqual([]);
    // P-0994 (TRX-769): it takes an Idempotency-Key as every admin write does.
    const bare = await app.request(`/admin/v1/offers/${target}/publish`, {
      method: 'POST',
      headers: { cookie: analyst.cookie, 'cf-connecting-ip': '203.0.113.9' },
    });
    expect(bare.status).toBe(400);
    expect(reasonOf((await bare.json()) as Json)).toBe('idempotency_key_required');
  });

  test('each read needs its own permission', async () => {
    for (const path of ['/billing/subscriptions', '/plans', '/billing/drift']) {
      expect({ path, status: (await get(outsider, path)).status }).toEqual({ path, status: 403 });
    }
    expect((await get(finance, '/reports/revenue?from=2026-12-01&to=2026-12-02')).status).toBe(403);
    expect((await get(finance, '/offers')).status).toBe(403);
    expect((await get(analyst, '/billing/subscriptions')).status).toBe(403);
  });

  // ---------------------------------------------------------------- P-0524: the A19 writes

  const post = async (who: Who, path: string, body: unknown, key = crypto.randomUUID()) => {
    const res = await app.request(`/admin/v1${path}`, {
      method: 'POST',
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': key,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Json };
  };
  const reason = 'checked against the provider dashboard';
  const statusOf = async (id: string) =>
    (
      await database.db.execute<{ status: string; log: Json[] }>(sql`
        SELECT status, attempt_log AS log FROM webhook_events WHERE id = ${id}::uuid`)
    )[0]!;

  test('A19 replay: a failed signed event goes back to received, audited; any other is 409 and unchanged', async () => {
    const failed = await webhook({ permanent: true });
    const done = await post(ops, `/billing/webhooks/${failed}/replay`, { reason });
    expect(done).toEqual({ status: 200, body: { id: failed, status: 'received' } });
    const after = await statusOf(failed);
    expect(after.status).toBe('received');
    // The new last attempt carries no permanent mark, so the retry and the admin agree.
    expect(after.log.at(-1)).toMatchObject({ replayed_by: ops.adminId });
    expect(after.log.at(-1)).not.toHaveProperty('permanent');
    expect(await auditOf(failed)).toEqual(['billing.webhook.replay']);

    const others: [string, string][] = [];
    for (const [label, status, signed] of [
      ['processed', 'processed', true],
      ['ignored', 'ignored', true],
      ['unsigned', 'failed', false],
      ['in flight', 'received', true],
    ] as const) {
      const [row] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status)
        VALUES ('revenuecat', ${`rp-${run}-${crypto.randomUUID()}`}, 'RENEWAL', ${signed}, '{}'::jsonb, ${status})
        RETURNING id::text AS id`);
      webhooks.push(row!.id);
      others.push([label, row!.id]);
    }
    for (const [label, id] of others) {
      const refused = await post(ops, `/billing/webhooks/${id}/replay`, { reason });
      expect({ label, status: refused.status, reason: reasonOf(refused.body) }).toEqual({
        label,
        status: 409,
        reason: 'illegal_state',
      });
      expect(await auditOf(id)).toEqual([]);
    }
    // A failed, signed event of another provider is not a billing event: 404, unchanged.
    const [foreign] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status)
      VALUES ('resend', ${`rp-${run}-${crypto.randomUUID()}`}, 'email.bounced', true, '{}'::jsonb, 'failed')
      RETURNING id::text AS id`);
    webhooks.push(foreign!.id);
    expect((await post(ops, `/billing/webhooks/${foreign!.id}/replay`, { reason })).status).toBe(
      404,
    );
    expect((await statusOf(foreign!.id)).status).toBe('failed');
    const processed = await post(ops, `/billing/webhooks/${others[0]![1]}/replay`, { reason });
    expect(String(processed.body.detail)).toContain('resync');
    expect((await statusOf(others[0]![1])).status).toBe('processed');
    expect(
      (await post(ops, `/billing/webhooks/${crypto.randomUUID()}/replay`, { reason })).status,
    ).toBe(404);
    // A replay needs billing.webhooks_replay and a reason.
    expect((await post(finance, `/billing/webhooks/${failed}/replay`, { reason })).status).toBe(
      403,
    );
    expect((await post(ops, `/billing/webhooks/${failed}/replay`, {})).status).toBe(422);
  });

  test('A19 resync: the role is recomputed and one store re-read recorded per request; no purchase keeps the role', async () => {
    const user = await member();
    const key = crypto.randomUUID();
    const first = await post(ops, `/billing/drift/${user}/resync`, { reason }, key);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ user_id: user, store_resync: 'requested' });
    expect(first.body.role_after).toBe(first.body.role_before);
    // The same request again: the same answer, still one re-read and one audit row.
    const again = await post(ops, `/billing/drift/${user}/resync`, { reason }, key);
    expect(again).toEqual(first);
    const reads = await database.db.execute<{ event_id: string; status: string }>(sql`
      SELECT event_id, status FROM webhook_events
       WHERE provider = 'revenuecat' AND event_id LIKE ${`restore:${user}:%`}`);
    expect([...reads].map((r) => ({ ...r }))).toEqual([
      { event_id: resyncEventId(user, key), status: 'received' },
    ]);
    expect(await auditOf(user)).toEqual(['billing.drift.resync']);
    expect(
      (await post(ops, `/billing/drift/${crypto.randomUUID()}/resync`, { reason })).status,
    ).toBe(404);
    // Another request (another key) records its own re-read.
    await post(ops, `/billing/drift/${user}/resync`, { reason }, crypto.randomUUID());
    const [count] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM webhook_events
       WHERE provider = 'revenuecat' AND event_id LIKE ${`restore:${user}:%`}`);
    expect(count!.n).toBe(2);
  });

  test('A19 resync corrects a drifted role; an erased member is 404 and writes nothing', async () => {
    const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
      max: 1,
      onnotice: () => {},
    });
    try {
      const drifted = await member();
      // The cached plan says gold while no grant backs it: the drift A19 lists.
      await owner`UPDATE users SET plan = 'gold' WHERE id = ${drifted}::uuid`;
      const [computed] = await database.db.execute<{ role: string; plan: string }>(sql`
        SELECT computed_role::text AS role, cached_plan::text AS plan FROM v_role_drift
         WHERE user_id = ${drifted}::uuid`);
      expect(computed).toMatchObject({ plan: 'gold' });
      const fixed = await post(ops, `/billing/drift/${drifted}/resync`, { reason });
      expect(fixed.status).toBe(200);
      expect(fixed.body).toMatchObject({ role_after: computed!.role });
      const [plan] = await database.db.execute<{ plan: string }>(sql`
        SELECT plan::text AS plan FROM users WHERE id = ${drifted}::uuid`);
      expect(plan!.plan).toBe('free');
      const [left] = await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM v_role_drift WHERE user_id = ${drifted}::uuid`);
      expect(left!.n).toBe(0);

      const erased = await member();
      await owner`UPDATE users SET deleted_at = now() WHERE id = ${erased}::uuid`;
      const gone = await post(ops, `/billing/drift/${erased}/resync`, { reason });
      expect(gone.status).toBe(404);
      expect(await auditOf(erased)).toEqual([]);
      const [reads] = await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM webhook_events WHERE event_id LIKE ${`restore:${erased}:%`}`);
      expect(reads!.n).toBe(0);
    } finally {
      await owner.end();
    }
  });

  test('A19 explain: an open difference is explained with its note once; billing.reconcile is required', async () => {
    const [runRow] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO reconciliation_runs (provider, range_from, range_to, status, finished_at)
      VALUES ('flutterwave', now() - interval '1 day', now(), 'completed', now())
      RETURNING id::text AS id`);
    runs.push(runRow!.id);
    const [item] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO reconciliation_items (first_run_id, provider, kind, provider_transaction_id)
      VALUES (${runRow!.id}::uuid, 'flutterwave', 'amount_mismatch', ${`fx-${run}`})
      RETURNING id::text AS id`);
    const note = 'Flutterwave fee shown gross on their side';
    expect(
      (await post(ops, `/billing/reconciliation/items/${item!.id}/explain`, { reason, note }))
        .status,
    ).toBe(403);
    const done = await post(reconciler, `/billing/reconciliation/items/${item!.id}/explain`, {
      reason,
      note,
    });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ id: item!.id, status: 'explained', note });
    expect(await auditOf(item!.id)).toEqual(['billing.reconciliation.explain']);
    const twice = await post(reconciler, `/billing/reconciliation/items/${item!.id}/explain`, {
      reason,
      note,
    });
    expect([twice.status, reasonOf(twice.body)]).toEqual([409, 'illegal_state']);
    const [stored] = await database.db.execute<{ status: string; note: string; by: string }>(sql`
      SELECT status, note, explained_by::text AS by FROM reconciliation_items WHERE id = ${item!.id}::uuid`);
    expect({ ...stored }).toEqual({ status: 'explained', note, by: reconciler.adminId });
  });

  // ---------------------------------------------------------------- P-0876: A23 payouts

  const PAYOUT_HEADER =
    'provider_payout_id,amount_usd_cents,fees_usd_cents,currency,amount_minor,period_from,period_to,arrival_date,status';
  /** One payout line; its period is in 2091, which no other suite uses, so the list sees only ours. */
  const payoutLine = (
    id: string,
    over: { amount?: string; status?: string; arrival?: string } = {},
  ) =>
    [
      `po-${run}-${id}`,
      over.amount ?? '125000',
      '1875',
      'NGN',
      '190000000',
      '2091-03-01',
      '2091-03-07',
      over.arrival ?? '',
      over.status ?? 'in_transit',
    ].join(',');
  const importPayouts = (who: Who, lines: string[], fileName = 'flw-2091-03.csv') =>
    post(who, '/billing/payouts/import', {
      provider: 'flutterwave',
      file_name: fileName,
      csv: [PAYOUT_HEADER, ...lines].join('\n'),
      reason,
    });
  const storedPayouts = async () =>
    (
      await database.db.execute<{
        id: string;
        status: string;
        arrival: string | null;
        amount: number;
      }>(sql`
        SELECT provider_payout_id AS id, status, arrival_date::text AS arrival,
               amount_usd_cents::int AS amount
          FROM payouts WHERE provider_payout_id LIKE ${`po-${run}-%`} ORDER BY provider_payout_id`)
    ).map((row) => ({ ...row }));
  const importAudits = async (adminId: string) =>
    (
      await database.db.execute<{ action: string; after: Json }>(sql`
        SELECT action, after FROM admin_audit_log
         WHERE admin_id = ${adminId}::uuid AND action = 'billing.payouts.import' ORDER BY id`)
    ).map((row) => ({ ...row }));

  test('A23 payouts import: all rows or none; a payout again may change only status, arrival and fees; billing.payouts.import is required', async () => {
    expect((await importPayouts(finance, [payoutLine('a')])).status).toBe(403);
    const first = await importPayouts(payoutImporter, [payoutLine('a'), payoutLine('b')]);
    expect([first.status, first.body]).toEqual([
      200,
      { provider: 'flutterwave', rows: 2, inserted: 2, updated: 0, unchanged: 0 },
    ]);
    // Again: one paid on arrival, one the same.
    const again = await importPayouts(payoutImporter, [
      payoutLine('a', { status: 'paid', arrival: '2091-03-09' }),
      payoutLine('b'),
    ]);
    expect(again.body).toMatchObject({ rows: 2, inserted: 0, updated: 1, unchanged: 1 });
    // A status alone is a change too.
    const failed = await importPayouts(payoutImporter, [payoutLine('b', { status: 'failed' })]);
    expect(failed.body).toMatchObject({ rows: 1, inserted: 0, updated: 1, unchanged: 0 });
    // A changed amount is another payout: refused for its line, and nothing of the file is written.
    const refused = await importPayouts(payoutImporter, [
      payoutLine('c'),
      payoutLine('b', { amount: '999' }),
    ]);
    expect([refused.status, reasonOf(refused.body)]).toEqual([422, 'validation']);
    expect((refused.body.errors as { path: string }[]).map((e) => e.path)).toEqual([
      'csv.line.3.amount_usd_cents',
    ]);
    // A file with a bad line writes none of its good ones either.
    const bad = await importPayouts(payoutImporter, [
      payoutLine('d'),
      payoutLine('e', { status: 'settled' }),
    ]);
    expect(bad.status).toBe(422);
    expect(await storedPayouts()).toEqual([
      { id: `po-${run}-a`, status: 'paid', arrival: '2091-03-09', amount: 125000 },
      { id: `po-${run}-b`, status: 'failed', arrival: null, amount: 125000 },
    ]);
    // One audit row per import written: the provider, the file and the counts; no amount or id.
    const audits = await importAudits(payoutImporter.adminId);
    expect(audits.map((a) => a.action)).toEqual([
      'billing.payouts.import',
      'billing.payouts.import',
      'billing.payouts.import',
    ]);
    expect(JSON.stringify(audits)).not.toContain('125000');
    expect(JSON.stringify(audits)).not.toContain(`po-${run}`);
  });

  test('A23 payouts list: newest import first, by provider and period; billing.read is required', async () => {
    await importPayouts(payoutImporter, [payoutLine('l1')], 'list-1.csv');
    await importPayouts(payoutImporter, [payoutLine('l2')], 'list-2.csv');
    expect((await get(outsider, '/billing/payouts')).status).toBe(403);
    const page = await get(
      finance,
      '/billing/payouts?provider=flutterwave&from=2091-03-05&to=2091-03-06&limit=100',
    );
    expect([page.status, page.cache]).toEqual([200, 'no-store']);
    const ours = (page.body.items as Json[]).filter((p) =>
      String(p.provider_payout_id).startsWith(`po-${run}-l`),
    );
    expect(ours.map((p) => [p.provider_payout_id, p.source_file, p.period_from])).toEqual([
      [`po-${run}-l2`, 'list-2.csv', '2091-03-01'],
      [`po-${run}-l1`, 'list-1.csv', '2091-03-01'],
    ]);
    const outside = await get(finance, '/billing/payouts?from=2092-01-01&limit=100');
    expect(
      (outside.body.items as Json[]).some((p) =>
        String(p.provider_payout_id).startsWith(`po-${run}`),
      ),
    ).toBe(false);
    expect(
      (await get(finance, '/billing/payouts?provider=app_store&limit=100')).body.items,
    ).not.toContainEqual(expect.objectContaining({ provider_payout_id: `po-${run}-l1` }));
  });

  // ---------------------------------------------------------------- P-0528: A21 changes

  /** P-1253: each current price row's `pending_approval_id`, by product/provider (and version id). */
  const pendingPrices = async (history = false) =>
    ((await get(pricer, `/prices${history ? '?history=true' : ''}`)).body.items as Json[]).map(
      (p) => ({ id: p.id, key: `${p.product}/${p.provider}`, pending: p.pending_approval_id }),
    );

  const send = async (who: Who, method: string, path: string, body: unknown) => {
    const res = await app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Json };
  };
  const decide = (approvalId: string) =>
    access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'billing-test' },
        adminId: approver.adminId,
        sessionId: approver.sessionId,
      },
      approvalId,
      null,
    );
  const actionsOf = async (approvalId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE approval_id = ${approvalId}::uuid ORDER BY action`)
    ).map((r) => r.action);
  const versions = async (product: string, provider: string) =>
    (
      await database.db.execute<{
        id: string;
        version: number;
        amount: number;
        trial: number;
        store: string;
        open: boolean;
        approval: string | null;
      }>(sql`
        SELECT p.id::text AS id, p.version, p.amount_usd_cents::int AS amount, p.trial_days AS trial,
               p.provider_product_id AS store, p.valid_to IS NULL AS open, p.approval_id::text AS approval
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.code = ${product} AND p.provider = ${provider}::payment_provider_t
         ORDER BY p.version`)
    ).map((r) => ({ ...r }));

  test('rule 17: A21 price change: approved by a second admin, one new version with the current store id; a retry writes nothing', async () => {
    const before = await versions('premium_monthly', 'flutterwave');
    const open = before.find((v) => v.open)!;
    try {
      // Rule 12: only Premium has a trial; the request is refused before anything is asked.
      const gold = await send(pricer, 'POST', '/prices', {
        product: 'gold_monthly',
        provider: 'flutterwave',
        amount_usd_cents: 1000,
        trial_days: 3,
        reason,
      });
      expect([gold.status, reasonOf(gold.body)]).toEqual([422, 'validation']);
      // A trial is at most 30 days.
      const long = await send(pricer, 'POST', '/prices', {
        product: 'premium_monthly',
        provider: 'flutterwave',
        amount_usd_cents: 300,
        trial_days: 31,
        reason,
      });
      expect([long.status, reasonOf(long.body)]).toEqual([422, 'validation']);
      // Both layers hold the cap: the request schema and the executor's own parse of the stored change.
      const longTrial = {
        product: 'premium_monthly',
        provider: 'flutterwave',
        amount_usd_cents: 300,
        trial_days: 31,
      };
      expect(AdminPriceCreateSchema.safeParse({ ...longTrial, reason }).success).toBe(false);
      expect(priceCreateExecutor.parse(longTrial)).toBeNull();
      expect(priceCreateExecutor.parse({ ...longTrial, trial_days: 30 })).not.toBeNull();
      const asked = await send(pricer, 'POST', '/prices', {
        product: 'premium_monthly',
        provider: 'flutterwave',
        amount_usd_cents: 300,
        trial_days: 3,
        reason,
      });
      expect(asked.status).toBe(202);
      const approvalId = asked.body.approval_id as string;
      // Nothing changed before the approval.
      expect(await versions('premium_monthly', 'flutterwave')).toEqual(before);
      // P-1253 (GAP-MOD10-123): the open version of that product and provider shows the request,
      // and no other row does; a closed version is never marked by a new version's request.
      const waiting = await pendingPrices();
      expect(waiting.filter((p) => p.pending !== null)).toEqual([
        { id: open.id, key: 'premium_monthly/flutterwave', pending: approvalId },
      ]);
      expect(
        (await pendingPrices(true)).filter((p) => p.pending !== null).map((p) => p.id),
      ).toEqual([open.id]);
      expect(await decide(approvalId)).toMatchObject({ ok: true });
      // Executed: nothing waits any more.
      expect((await pendingPrices()).filter((p) => p.pending !== null)).toEqual([]);
      const after = await versions('premium_monthly', 'flutterwave');
      const fresh = after.find((v) => v.approval === approvalId)!;
      expect(fresh).toMatchObject({ version: open.version + 1, amount: 300, trial: 3, open: true });
      // The store product id is the current version's, never typed: a placeholder stays one.
      expect(fresh.store).toBe(open.store);
      expect(after.find((v) => v.id === open.id)!.open).toBe(false);
      expect(after.filter((v) => v.open)).toHaveLength(1);
      expect(await actionsOf(approvalId)).toEqual([
        'approval.approve',
        'approval.execute',
        'billing.price.create',
        'billing.price.create.request',
      ]);
      // A retried execution of the same approval writes no second version.
      await withAdminTx(database, (tx) =>
        priceCreateExecutor.execute(tx, {
          approvalId,
          targetId: 'premium_monthly/flutterwave',
          change: {
            product: 'premium_monthly',
            provider: 'flutterwave',
            amount_usd_cents: 300,
            trial_days: 3,
          },
        } as never),
      );
      expect(await versions('premium_monthly', 'flutterwave')).toEqual(after);

      // Closing it: approved, the version closes; closing it again is refused.
      const close = await send(pricer, 'POST', `/prices/${fresh.id}/close`, { reason });
      expect(close.status).toBe(202);
      // P-1253: a close waiting marks the version it would close.
      expect((await pendingPrices()).filter((p) => p.pending !== null)).toEqual([
        { id: fresh.id, key: 'premium_monthly/flutterwave', pending: close.body.approval_id },
      ]);
      expect(await decide(close.body.approval_id as string)).toMatchObject({ ok: true });
      expect(
        (await versions('premium_monthly', 'flutterwave')).find((v) => v.id === fresh.id)!.open,
      ).toBe(false);
      const again = await send(pricer, 'POST', `/prices/${fresh.id}/close`, { reason });
      expect([again.status, reasonOf(again.body)]).toEqual([409, 'illegal_state']);
      // plans.manage is needed.
      expect(
        (
          await send(finance, 'POST', '/prices', {
            product: 'premium_monthly',
            provider: 'flutterwave',
            amount_usd_cents: 300,
            trial_days: 0,
            reason,
          })
        ).status,
      ).toBe(403);
    } finally {
      // The seeded price is shared with other suites: put it back as it was.
      await withAdminTx(database, async (tx) => {
        await tx.execute(sql`DELETE FROM prices WHERE id IN (
          SELECT p.id FROM prices p JOIN products pr ON pr.id = p.product_id
           WHERE pr.code = 'premium_monthly' AND p.provider = 'flutterwave' AND p.approval_id IS NOT NULL)`);
        await tx.execute(
          sql`UPDATE prices SET valid_to = NULL, is_active = true WHERE id = ${open.id}::uuid`,
        );
      });
    }
  });

  test('A21 matrix: approved, the cell changes and the version rises; read-only cells are 422 listing them; a retry writes nothing', async () => {
    const cell = async () =>
      (
        await database.db.execute<{ value: unknown; version: number }>(sql`
          SELECT (SELECT value FROM role_entitlements WHERE role = 'ACTIVE' AND entitlement_key = 'chat.read_receipts') AS value,
                 (SELECT version::int FROM entitlement_matrix_version) AS version`)
      )[0]!;
    const start = await cell();
    try {
      const readOnly = await send(pricer, 'PUT', '/entitlements/matrix', {
        changes: [
          { role: 'SUPER', key: 'spotlight.turns_per_week', value: 5 },
          { role: 'ACTIVE', key: 'discovery.specs_per_day', value: 60 },
        ],
        reason,
      });
      expect(readOnly.status).toBe(422);
      expect(readOnly.body.read_only_keys).toEqual([
        'discovery.specs_per_day',
        'spotlight.turns_per_week',
      ]);
      const wrong = await send(pricer, 'PUT', '/entitlements/matrix', {
        changes: [{ role: 'ACTIVE', key: 'chat.read_receipts', value: 3 }],
        reason,
      });
      expect(wrong.status).toBe(422);
      const asked = await send(pricer, 'PUT', '/entitlements/matrix', {
        changes: [{ role: 'ACTIVE', key: 'chat.read_receipts', value: !start.value }],
        reason,
      });
      expect(asked.status).toBe(202);
      const approvalId = asked.body.approval_id as string;
      // P-1253 (GAP-MOD10-123): the matrix read shows the change waiting, until it is decided.
      expect((await get(pricer, '/entitlements/matrix')).body.pending_approval_id).toBe(approvalId);
      expect(await decide(approvalId)).toMatchObject({ ok: true });
      expect((await get(pricer, '/entitlements/matrix')).body.pending_approval_id).toBeNull();
      const changed = await cell();
      expect(changed.value).toBe(!start.value);
      expect(changed.version).toBeGreaterThan(start.version);
      expect(await actionsOf(approvalId)).toEqual([
        'approval.approve',
        'approval.execute',
        'billing.matrix.update',
        'billing.matrix.update.request',
      ]);
      // A retried execution of the same approval writes nothing and raises no version.
      await withAdminTx(database, (tx) =>
        matrixUpdateExecutor.execute(tx, {
          approvalId,
          targetId: null,
          change: { changes: [{ role: 'ACTIVE', key: 'chat.read_receipts', value: !start.value }] },
        } as never),
      );
      expect(await cell()).toEqual(changed);
    } finally {
      await withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE role_entitlements SET value = ${JSON.stringify(start.value)}::jsonb
                        WHERE role = 'ACTIVE' AND entitlement_key = 'chat.read_receipts'`),
      );
    }
  });

  // ---------------------------------------------------------------- P-0529: exports

  const exportsOf = async (where: SQL) =>
    (
      await database.db.execute<{
        id: string;
        requested_by: string;
        permission_key: string;
        approval_id: string | null;
        module: string;
        kind: string;
        filters: Json;
        format: string;
        status: string;
      }>(sql`
        SELECT id::text AS id, requested_by::text AS requested_by, permission_key,
               approval_id::text AS approval_id, module, kind, filters, format, status::text AS status
          FROM admin_exports WHERE ${where} ORDER BY created_at`)
    ).map((r) => ({ ...r }));
  const decideAs = (who: Who, approvalId: string) =>
    access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'billing-test' },
        adminId: who.adminId,
        sessionId: who.sessionId,
      },
      approvalId,
      null,
    );
  const exportRequest = {
    kind: 'transactions',
    from: '2026-01-01',
    to: '2026-03-31',
    format: 'csv',
    reason,
  };

  test('P-1253: a request past its expiry no longer marks a price or the matrix; nothing waits by default', async () => {
    expect((await pendingPrices(true)).every((p) => p.pending === null)).toBe(true);
    expect((await get(pricer, '/entitlements/matrix')).body.pending_approval_id).toBeNull();
    const price = await send(pricer, 'POST', '/prices', {
      product: 'gold_monthly',
      provider: 'flutterwave',
      amount_usd_cents: 900,
      trial_days: 0,
      reason,
    });
    const matrix = await send(pricer, 'PUT', '/entitlements/matrix', {
      changes: [{ role: 'ACTIVE', key: 'chat.read_receipts', value: true }],
      reason,
    });
    expect([price.status, matrix.status]).toEqual([202, 202]);
    const ids = [price.body.approval_id as string, matrix.body.approval_id as string];
    try {
      expect(
        (await pendingPrices()).find((p) => p.key === 'gold_monthly/flutterwave')!.pending,
      ).toBe(ids[0]);
      expect((await get(pricer, '/entitlements/matrix')).body.pending_approval_id).toBe(ids[1]);
      // Past its expiry it can no longer be approved, so it no longer blocks the page.
      await withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE admin_approvals SET expires_at = now() - interval '1 minute'
                        WHERE id IN (${ids[0]}::uuid, ${ids[1]}::uuid)`),
      );
      expect(
        (await pendingPrices()).find((p) => p.key === 'gold_monthly/flutterwave')!.pending,
      ).toBeNull();
      expect((await get(pricer, '/entitlements/matrix')).body.pending_approval_id).toBeNull();
    } finally {
      await withAdminTx(database, (tx) =>
        tx.execute(
          sql`UPDATE admin_approvals SET status = 'cancelled' WHERE id IN (${ids[0]}::uuid, ${ids[1]}::uuid)`,
        ),
      );
    }
  });

  test('A19 export: asked for approval, queued for the requester once a second holder approves; a retry files nothing more', async () => {
    for (const bad of [
      { ...exportRequest, kind: 'webhooks' },
      { ...exportRequest, format: 'xlsx' },
      { ...exportRequest, from: '2025-01-01', to: '2026-03-31' },
      { ...exportRequest, from: '2026-04-01' },
    ]) {
      const refused = await send(exporter, 'POST', '/billing/exports', bad);
      expect([refused.status, reasonOf(refused.body)]).toEqual([422, 'validation']);
    }
    const asked = await send(exporter, 'POST', '/billing/exports', exportRequest);
    expect(asked.status).toBe(202);
    const approvalId = asked.body.approval_id as string;
    const filed = sql`approval_id = ${approvalId}::uuid`;
    // Nothing is queued before the approval.
    expect(await exportsOf(filed)).toEqual([]);
    expect(await decideAs(exportApprover, approvalId)).toMatchObject({ ok: true });
    const [row, ...more] = await exportsOf(filed);
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      // The requester's file, not the approver's.
      requested_by: exporter.adminId,
      permission_key: 'billing.export',
      module: 'A19',
      kind: 'billing_transactions',
      filters: { from: '2026-01-01', to: '2026-03-31' },
      format: 'csv',
      status: 'queued',
    });
    expect(await actionsOf(approvalId)).toEqual([
      'approval.approve',
      'approval.execute',
      'billing.export',
      'billing.export.request',
    ]);
    // A retried execution of the same approval files no second export.
    await withAdminTx(database, (tx) =>
      billingExportExecutor.execute(tx, {
        approvalId,
        targetId: null,
        change: { kind: 'transactions', from: '2026-01-01', to: '2026-03-31', format: 'csv' },
      } as never),
    );
    expect(await exportsOf(filed)).toHaveLength(1);
    // Decided once: a second approval is refused and files nothing.
    expect(await decideAs(exportApprover, approvalId)).toMatchObject({ ok: false });
    expect(await exportsOf(filed)).toHaveLength(1);
  });

  test('A19 export: billing.export held through a country scope never counts: refused, nothing asked or queued', async () => {
    const refused = await send(countryExporter, 'POST', '/billing/exports', exportRequest);
    // The scope check answers not_found, never permission, so scope cannot be probed (platform/auth/admin.ts).
    expect([refused.status, reasonOf(refused.body)]).toEqual([404, 'not_found']);
    const [asked] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_approvals
       WHERE requested_by = ${countryExporter.adminId}::uuid`);
    expect(asked!.n).toBe(0);
    expect(await exportsOf(sql`requested_by = ${countryExporter.adminId}::uuid`)).toEqual([]);
  });

  test('A23 export: daily totals queued at once under a reason, audited; analytics.export only', async () => {
    const body = {
      from: '2026-01-01',
      to: '2026-01-31',
      include_sandbox: true,
      format: 'csv',
      reason,
    };
    const { reason: _reason, ...noReason } = body;
    const missing = await send(revenueAnalyst, 'POST', '/reports/revenue/exports', noReason);
    expect([missing.status, reasonOf(missing.body)]).toEqual([422, 'validation']);
    const outsiderTry = await send(exporter, 'POST', '/reports/revenue/exports', body);
    expect([outsiderTry.status, reasonOf(outsiderTry.body)]).toEqual([403, 'permission']);
    const queued = await send(revenueAnalyst, 'POST', '/reports/revenue/exports', body);
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({
      module: 'A23',
      kind: 'revenue_daily',
      format: 'csv',
      status: 'queued',
      filters: { from: '2026-01-01', to: '2026-01-31', include_sandbox: true },
    });
    const [row] = await exportsOf(sql`id = ${queued.body.id as string}::uuid`);
    expect(row).toMatchObject({
      requested_by: revenueAnalyst.adminId,
      permission_key: 'analytics.export',
      approval_id: null,
    });
    const audited = await auditOf(queued.body.id as string);
    expect(audited).toEqual(['billing.revenue.export']);
  });
});

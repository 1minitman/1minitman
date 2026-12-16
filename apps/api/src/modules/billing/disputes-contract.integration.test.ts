import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  adminDisputeAcceptRoute,
  adminDisputeEvidenceRoute,
  adminDisputeSubmitRoute,
} from '@1minitman/contracts/routes';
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
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { postgresDisputeStore } from './index';

// MOD-19-QA-followup-route-coverage-2, part b (P-0614; TRX-399; GAP-MOD19-10): the dispute
// decisions (accept, submit) and the evidence pack against their contracts (#596's expectContract),
// with real admin sessions (one holding only `billing.disputes`) and the real store. These routes
// call no vendor: a decision is handed to the worker's `billing.sync` through `webhook_events`
// (`dispute:<id>`), which this file removes afterwards; the vendor is never reached. Fixtures as
// disputes.integration.test.ts makes them; every row is synthetic and goes afterwards, except
// admins and audit rows (their sessions are revoked).

const url = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)('dispute operations against their contract', () => {
  let database: Database;
  let owner: postgres.Sql;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const users: string[] = [];
  const events: string[] = [];
  const reason = 'a synthetic dispute decision for the contract test';

  interface Who {
    adminId: string;
    cookie: string;
  }
  let handler: Who;
  let bare: Who;
  const nobody: Who = { adminId: '', cookie: '' };

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Dispute Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      if (permissions.length > 0) {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `dc_${label}_${letters}`,
            name: `Test ${label}`,
            description: 'dispute contract test role',
          })
          .returning({ id: adminRoles.id });
        roleIds.push(role?.id ?? '');
        for (const permissionKey of permissions) {
          await tx.insert(adminRolePermissions).values({ roleId: role?.id ?? '', permissionKey });
        }
        await tx
          .insert(adminUserRoles)
          .values({ adminId: id, roleId: role?.id ?? '', scopeKind: 'global' });
      }
      await tx.insert(adminMfaFactors).values({
        adminId: id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return id;
    });
    admins.push(adminId);
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
    });
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, cookie };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    access = createAdminAccess({ appEnv: 'local', database });
    handler = await makeAdmin('handler', ['billing.disputes']);
    bare = await makeAdmin('bare', []);
    const base = testAppDeps();
    const auth = { ...base.surfaces.auth, admin: createAdminGuards(access.ports) };
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth,
        adminAccess: { readMe: access.readMe },
        adminDisputes: postgresDisputeStore(database),
      },
    });
    unwiredApp = createApp({
      ...base,
      surfaces: { ...base.surfaces, auth, adminAccess: { readMe: access.readMe } },
    });
  });

  afterAll(async () => {
    if (users.length > 0) {
      await owner`DELETE FROM support_tickets WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM usage_counters WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      // Clean-up only: `consent_records` is append-only (as in disputes.integration.test.ts).
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${users}::uuid[])`;
      });
      await owner`DELETE FROM invoices WHERE user_id = ANY(${users}::uuid[])`;
      await owner`UPDATE transactions SET device_id = NULL, refund_policy_document_id = NULL
                   WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM devices WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM disputes WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner`DELETE FROM webhook_events WHERE event_id = ANY(${events}::text[])`;
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roleIds));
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

  /** A web payment of $9.75 and a chargeback on it, as billing.disputes_sync copies one. */
  const disputed = async (status = 'needs_response') => {
    const user = crypto.randomUUID();
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`dspc-${user}@example.invalid`}, 'Test', 'active', 10)`;
    users.push(user);
    const [price] = await owner<{ id: string; product: number }[]>`
      SELECT pr.id::text AS id, p.id::int AS product FROM prices pr
        JOIN products p ON p.id = pr.product_id
       WHERE pr.provider = 'flutterwave' AND pr.valid_to IS NULL ORDER BY p.id LIMIT 1`;
    const flw = String(Math.floor(Math.random() * 1e12));
    const [tx] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                occurred_at, environment)
      VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'flutterwave', ${flw},
              ${`flutterwave:dspc-${flw}`}, 'purchase', 'succeeded', 975, 'card',
              '2026-12-01T10:00:00Z', 'sandbox')
      RETURNING id::text AS id`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO disputes (transaction_id, provider_dispute_id, reason, amount_usd_cents, status,
                            evidence_due_by)
      VALUES (${tx!.id}::uuid, ${`cbc-${flw}`}, 'Fraudulent transaction', 975,
              ${status}::dispute_status_t, '2026-12-30T00:00:00Z')
      RETURNING id::text AS id`;
    events.push(`dispute:${row!.id}`);
    return row!.id;
  };

  const request = (
    who: Who,
    method: 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    target = app,
  ) => {
    const all: Record<string, string> = {
      'cf-connecting-ip': '203.0.113.9',
      'idempotency-key': crypto.randomUUID(),
      ...(who.cookie ? { cookie: who.cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    };
    for (const [name, value] of Object.entries(all)) if (value === '') delete all[name];
    return target.request(path, {
      method,
      headers: all,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  const UNKNOWN = '01900000-0000-7000-8000-00000000dead';

  test('accept: 202, then 409 already decided; 409 not pending; 404, 422, 400, 401, 403, 503', async () => {
    const route = adminDisputeAcceptRoute;
    const id = await disputed();
    const won = await disputed('won');
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/accept`, {
        reason,
        extra: 1,
      }),
      422,
    );
    await expectContract(
      route,
      await request(
        handler,
        'POST',
        `/admin/v1/billing/disputes/${id}/accept`,
        { reason },
        { 'idempotency-key': '' },
      ),
      400,
    );
    await expectContract(
      route,
      await request(nobody, 'POST', `/admin/v1/billing/disputes/${id}/accept`, { reason }),
      401,
    );
    await expectContract(
      route,
      await request(bare, 'POST', `/admin/v1/billing/disputes/${id}/accept`, { reason }),
      403,
    );
    await expectContract(
      route,
      await request(
        handler,
        'POST',
        `/admin/v1/billing/disputes/${id}/accept`,
        { reason },
        {},
        unwiredApp,
      ),
      503,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${UNKNOWN}/accept`, { reason }),
      404,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${won}/accept`, { reason }),
      409,
    );
    const accepted = (await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/accept`, { reason }),
      202,
    )) as { id: string };
    expect(accepted.id).toBe(id);
    const again = (await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/accept`, { reason }),
      409,
    )) as { reason: string };
    expect(again.reason).toBe('already_decided');
  });

  test('submit: 202, then 409 already decided; 409 not pending; 404, 422, 400, 401, 403, 503', async () => {
    const route = adminDisputeSubmitRoute;
    const id = await disputed();
    const closed = await disputed('closed');
    const body = { comment: 'Delivered as described; usage logs attached.', reason };
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/submit`, {
        comment: 'no',
        reason,
      }),
      422,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/submit`, body, {
        'idempotency-key': '',
      }),
      400,
    );
    await expectContract(
      route,
      await request(nobody, 'POST', `/admin/v1/billing/disputes/${id}/submit`, body),
      401,
    );
    await expectContract(
      route,
      await request(bare, 'POST', `/admin/v1/billing/disputes/${id}/submit`, body),
      403,
    );
    await expectContract(
      route,
      await request(
        handler,
        'POST',
        `/admin/v1/billing/disputes/${id}/submit`,
        body,
        {},
        unwiredApp,
      ),
      503,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${UNKNOWN}/submit`, body),
      404,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${closed}/submit`, body),
      409,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/submit`, body),
      202,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/submit`, body),
      409,
    );
  });

  test('evidence pack: 200, 409 once decided; 404, 422, 400, 401, 403, 503', async () => {
    const route = adminDisputeEvidenceRoute;
    const id = await disputed();
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/evidence-pack`, {}),
      422,
    );
    await expectContract(
      route,
      await request(
        handler,
        'POST',
        `/admin/v1/billing/disputes/${id}/evidence-pack`,
        { reason },
        { 'idempotency-key': '' },
      ),
      400,
    );
    await expectContract(
      route,
      await request(nobody, 'POST', `/admin/v1/billing/disputes/${id}/evidence-pack`, { reason }),
      401,
    );
    await expectContract(
      route,
      await request(bare, 'POST', `/admin/v1/billing/disputes/${id}/evidence-pack`, { reason }),
      403,
    );
    await expectContract(
      route,
      await request(
        handler,
        'POST',
        `/admin/v1/billing/disputes/${id}/evidence-pack`,
        { reason },
        {},
        unwiredApp,
      ),
      503,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${UNKNOWN}/evidence-pack`, {
        reason,
      }),
      404,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/evidence-pack`, { reason }),
      200,
    );
    // Decided: the pack is for a pending dispute only.
    await expectContract(
      adminDisputeAcceptRoute,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/accept`, { reason }),
      202,
    );
    await expectContract(
      route,
      await request(handler, 'POST', `/admin/v1/billing/disputes/${id}/evidence-pack`, { reason }),
      409,
    );
  });
});

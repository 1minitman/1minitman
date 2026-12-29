import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  adminDeactivateRoute,
  adminExportDownloadLinkRoute,
  adminExportRoute,
  adminReactivateRoute,
  adminResendInviteRoute,
  adminResetMfaRoute,
  auditChainRunRequestRoute,
  auditChainStatusRoute,
  auditEntryRoute,
  auditExportRoute,
  roleMatrixExportRoute,
} from '@1minitman/contracts/routes';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { acquireSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminExports,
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
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { testAppDeps } from '../../platform/observability/test-support';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { createAdminAccess, type AdminAccess } from './index';
import { sessionCookie } from './infrastructure/session-cookie';

// MOD-19-QA-followup-route-coverage-2, part b (P-0614; TRX-399; GAP-MOD19-10): the admin-access
// operations the contract freeze still listed, each against its contract (#596's expectContract):
// the four admin actions (approval requests), the audit chain status, one audit entry, a chain-run
// request, the audit and role-matrix exports, and an export's read and download link. Real admin
// sessions holding only the operation's permission (as #587's enumeration makes them); 503 from an
// app with the module unwired. The download link is checked for its permission and contract only,
// never its value: a fake signer keeps any real signature out. Every row is synthetic and goes
// afterwards, except audit rows and admins, which cannot be deleted (their sessions are revoked).

const adminUrl = process.env.ADMIN_DATABASE_URL;
const DAY_MS = 86_400_000;
const CHAIN_JOB = 'audit.verify_chain';

describe.skipIf(!adminUrl)('admin-access operations against their contract', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const reason = 'a synthetic change for the contract test';

  interface Who {
    adminId: string;
    cookie: string;
  }
  const nobody: Who = { adminId: '', cookie: '' };

  /** An admin holding exactly `permissions`, in `status`, with a fresh step-up unless `stale`. */
  const makeAdmin = async (
    label: string,
    permissions: string[],
    options: { status?: 'active' | 'suspended' | 'deactivated'; stale?: boolean } = {},
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Contract Admin',
          displayName: label,
          status: options.status ?? 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      if (permissions.length > 0) {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `ao_${label}_${letters}`,
            name: `Test ${label}`,
            description: 'admin operations contract test role',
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
    if ((options.status ?? 'active') !== 'active') return { adminId, cookie: '' };
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
      verified: !options.stale,
    });
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, cookie };
  };

  /** An invited admin (no password, no session): the target of a resend. */
  const invited = async (label: string) => {
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Invited Admin',
          displayName: label,
          status: 'invited',
        })
        .returning({ id: adminUsers.id }),
    );
    admins.push(row!.id);
    return row!.id;
  };

  let manager: Who;
  let reader: Who;
  let exporter: Who;
  let staleExporter: Who;
  let verifier: Who;
  let bare: Who;

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({
      appEnv: 'local',
      database,
      // A fake signer: the link's value is never the subject here, and no real signature exists.
      exportsStorage: {
        presignDownload: () => ({
          url: 'https://exports.invalid/synthetic',
          expiresAt: new Date(Date.now() + 300_000),
        }),
      },
    });
    manager = await makeAdmin('manager', ['admins.manage']);
    reader = await makeAdmin('reader', ['audit.read']);
    exporter = await makeAdmin('exporter', ['audit.export']);
    staleExporter = await makeAdmin('staleexp', ['audit.export'], { stale: true });
    verifier = await makeAdmin('verifier', ['audit.verify_chain']);
    bare = await makeAdmin('bare', []);
    const base = testAppDeps();
    const auth = { ...base.surfaces.auth, admin: createAdminGuards(access.ports) };
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth,
        idempotency: createMemoryIdempotencyStore(),
        adminAccess: {
          readMe: access.readMe,
          approvals: access.approvals,
          auditLog: access.auditLog,
          exports: access.exports,
        },
      },
    });
    unwiredApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth,
        idempotency: createMemoryIdempotencyStore(),
        adminAccess: { readMe: access.readMe },
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminExports).where(inArray(adminExports.requestedBy, admins));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roleIds));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  /** One admin request; `who.cookie` empty sends no session; a write gets a fresh key unless
   * `headers` sets `idempotency-key` ('' leaves it out). */
  const request = (
    who: Who,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    target = app,
  ) => {
    const all: Record<string, string> = {
      'cf-connecting-ip': '203.0.113.9',
      ...(who.cookie ? { cookie: who.cookie } : {}),
      ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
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

  describe('admin actions: approval requests (admins.manage)', () => {
    test('resend-invite: 202 for an invited admin; 409 for an active one; 404, 403 self, 422, 400, 401, 403, 503', async () => {
      const route = adminResendInviteRoute;
      const target = await invited('inviteme');
      const active = await makeAdmin('activeone', []);
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${target}/resend-invite`, { reason }),
        202,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${active.adminId}/resend-invite`, {
          reason,
        }),
        409,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${UNKNOWN}/resend-invite`, { reason }),
        404,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${manager.adminId}/resend-invite`, {
          reason,
        }),
        403,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${target}/resend-invite`, {
          reason: 'no',
        }),
        422,
      );
      await expectContract(
        route,
        await request(
          manager,
          'POST',
          `/admin/v1/admins/${target}/resend-invite`,
          { reason },
          { 'idempotency-key': '' },
        ),
        400,
      );
      await expectContract(
        route,
        await request(nobody, 'POST', `/admin/v1/admins/${target}/resend-invite`, { reason }),
        401,
      );
      await expectContract(
        route,
        await request(bare, 'POST', `/admin/v1/admins/${target}/resend-invite`, { reason }),
        403,
      );
      await expectContract(
        route,
        await request(
          manager,
          'POST',
          `/admin/v1/admins/${target}/resend-invite`,
          { reason },
          {},
          unwiredApp,
        ),
        503,
      );
    });

    test('reactivate: 202 for a suspended admin; 409 for an active one; 404, 403 self, 422, 400, 401, 403, 503', async () => {
      const route = adminReactivateRoute;
      const suspended = await makeAdmin('suspended', [], { status: 'suspended' });
      const active = await makeAdmin('activetwo', []);
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${suspended.adminId}/reactivate`, {
          reason,
        }),
        202,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${active.adminId}/reactivate`, { reason }),
        409,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${UNKNOWN}/reactivate`, { reason }),
        404,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${manager.adminId}/reactivate`, {
          reason,
        }),
        403,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${suspended.adminId}/reactivate`, {}),
        422,
      );
      await expectContract(
        route,
        await request(
          manager,
          'POST',
          `/admin/v1/admins/${suspended.adminId}/reactivate`,
          { reason },
          { 'idempotency-key': '' },
        ),
        400,
      );
      await expectContract(
        route,
        await request(nobody, 'POST', `/admin/v1/admins/${suspended.adminId}/reactivate`, {
          reason,
        }),
        401,
      );
      await expectContract(
        route,
        await request(bare, 'POST', `/admin/v1/admins/${suspended.adminId}/reactivate`, { reason }),
        403,
      );
      await expectContract(
        route,
        await request(
          manager,
          'POST',
          `/admin/v1/admins/${suspended.adminId}/reactivate`,
          { reason },
          {},
          unwiredApp,
        ),
        503,
      );
    });

    test('deactivate: 202 for an active admin; 409 for a deactivated one; 404, 403 self, 422, 400, 401, 403, 503', async () => {
      const route = adminDeactivateRoute;
      const active = await makeAdmin('leaving', []);
      const gone = await makeAdmin('gone', [], { status: 'deactivated' });
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${active.adminId}/deactivate`, { reason }),
        202,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${gone.adminId}/deactivate`, { reason }),
        409,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${UNKNOWN}/deactivate`, { reason }),
        404,
      );
      // Rule 42: never oneself.
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${manager.adminId}/deactivate`, {
          reason,
        }),
        403,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${active.adminId}/deactivate`, {
          reason,
          reassign_to: active.adminId,
        }),
        422,
      );
      await expectContract(
        route,
        await request(
          manager,
          'POST',
          `/admin/v1/admins/${active.adminId}/deactivate`,
          { reason },
          { 'idempotency-key': '' },
        ),
        400,
      );
      await expectContract(
        route,
        await request(nobody, 'POST', `/admin/v1/admins/${active.adminId}/deactivate`, { reason }),
        401,
      );
      await expectContract(
        route,
        await request(bare, 'POST', `/admin/v1/admins/${active.adminId}/deactivate`, { reason }),
        403,
      );
      await expectContract(
        route,
        await request(
          manager,
          'POST',
          `/admin/v1/admins/${active.adminId}/deactivate`,
          { reason },
          {},
          unwiredApp,
        ),
        503,
      );
    });

    test('reset-mfa: 202 for an active admin; 409 for a deactivated one; 404, 403 self, 422, 400, 401, 403, 503', async () => {
      const route = adminResetMfaRoute;
      const active = await makeAdmin('lostkey', []);
      const gone = await makeAdmin('gonetwo', [], { status: 'deactivated' });
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${active.adminId}/reset-mfa`, { reason }),
        202,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${gone.adminId}/reset-mfa`, { reason }),
        409,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${UNKNOWN}/reset-mfa`, { reason }),
        404,
      );
      // Rule 42: never one's own factors.
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${manager.adminId}/reset-mfa`, { reason }),
        403,
      );
      await expectContract(
        route,
        await request(manager, 'POST', `/admin/v1/admins/${active.adminId}/reset-mfa`, {
          reason: 'x',
        }),
        422,
      );
      await expectContract(
        route,
        await request(
          manager,
          'POST',
          `/admin/v1/admins/${active.adminId}/reset-mfa`,
          { reason },
          { 'idempotency-key': '' },
        ),
        400,
      );
      await expectContract(
        route,
        await request(nobody, 'POST', `/admin/v1/admins/${active.adminId}/reset-mfa`, { reason }),
        401,
      );
      await expectContract(
        route,
        await request(bare, 'POST', `/admin/v1/admins/${active.adminId}/reset-mfa`, { reason }),
        403,
      );
      await expectContract(
        route,
        await request(
          manager,
          'POST',
          `/admin/v1/admins/${active.adminId}/reset-mfa`,
          { reason },
          {},
          unwiredApp,
        ),
        503,
      );
    });
  });

  describe('audit (audit.read, audit.export, audit.verify_chain)', () => {
    test('chain status: 200, 401, 403, 503', async () => {
      const route = auditChainStatusRoute;
      await expectContract(
        route,
        await request(reader, 'GET', '/admin/v1/audit/chain-status'),
        200,
      );
      await expectContract(
        route,
        await request(nobody, 'GET', '/admin/v1/audit/chain-status'),
        401,
      );
      await expectContract(route, await request(bare, 'GET', '/admin/v1/audit/chain-status'), 403);
      await expectContract(
        route,
        await request(reader, 'GET', '/admin/v1/audit/chain-status', undefined, {}, unwiredApp),
        503,
      );
    });

    test('one entry: 200, 404 unknown, 422 malformed, 401, 403, 503', async () => {
      const route = auditEntryRoute;
      await withAdminTx(database, (tx) =>
        tx.insert(adminAuditLog).values({
          adminId: reader.adminId,
          action: 'test.contract.entry',
          targetType: `t_audit_${run}`,
          targetId: run,
        }),
      );
      const [row] = (await database.db.execute(sql`
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
               id::text AS id
          FROM admin_audit_log WHERE target_type = ${`t_audit_${run}`} LIMIT 1`)) as unknown as {
        created_at: string;
        id: string;
      }[];
      const at = encodeURIComponent(row!.created_at);
      await expectContract(
        route,
        await request(reader, 'GET', `/admin/v1/audit/${at}/${row!.id}`),
        200,
      );
      await expectContract(
        route,
        await request(reader, 'GET', `/admin/v1/audit/${at}/9223372036854775807`),
        404,
      );
      await expectContract(route, await request(reader, 'GET', '/admin/v1/audit/yesterday/1'), 422);
      await expectContract(
        route,
        await request(nobody, 'GET', `/admin/v1/audit/${at}/${row!.id}`),
        401,
      );
      await expectContract(
        route,
        await request(bare, 'GET', `/admin/v1/audit/${at}/${row!.id}`),
        403,
      );
      await expectContract(
        route,
        await request(reader, 'GET', `/admin/v1/audit/${at}/${row!.id}`, undefined, {}, unwiredApp),
        503,
      );
    });

    test('audit export: 202, 422, 400, 401, 403, 403 stale step-up, 503', async () => {
      const route = auditExportRoute;
      const body = {
        from: new Date(Date.now() - DAY_MS).toISOString(),
        to: new Date().toISOString(),
        format: 'csv',
        reason,
      };
      await expectContract(
        route,
        await request(exporter, 'POST', '/admin/v1/audit/exports', body),
        202,
      );
      await expectContract(
        route,
        await request(exporter, 'POST', '/admin/v1/audit/exports', { ...body, format: 'xlsx' }),
        422,
      );
      await expectContract(
        route,
        await request(exporter, 'POST', '/admin/v1/audit/exports', body, { 'idempotency-key': '' }),
        400,
      );
      await expectContract(
        route,
        await request(nobody, 'POST', '/admin/v1/audit/exports', body),
        401,
      );
      await expectContract(
        route,
        await request(bare, 'POST', '/admin/v1/audit/exports', body),
        403,
      );
      await expectContract(
        route,
        await request(staleExporter, 'POST', '/admin/v1/audit/exports', body),
        403,
      );
      await expectContract(
        route,
        await request(exporter, 'POST', '/admin/v1/audit/exports', body, {}, unwiredApp),
        503,
      );
    });

    test('role matrix export: 202, 422, 400, 401, 403, 403 stale step-up, 503', async () => {
      const route = roleMatrixExportRoute;
      const body = { format: 'csv', reason };
      await expectContract(
        route,
        await request(exporter, 'POST', '/admin/v1/matrix/exports', body),
        202,
      );
      await expectContract(
        route,
        await request(exporter, 'POST', '/admin/v1/matrix/exports', { format: 'csv', reason: 'x' }),
        422,
      );
      await expectContract(
        route,
        await request(exporter, 'POST', '/admin/v1/matrix/exports', body, {
          'idempotency-key': '',
        }),
        400,
      );
      await expectContract(
        route,
        await request(nobody, 'POST', '/admin/v1/matrix/exports', body),
        401,
      );
      await expectContract(
        route,
        await request(bare, 'POST', '/admin/v1/matrix/exports', body),
        403,
      );
      await expectContract(
        route,
        await request(staleExporter, 'POST', '/admin/v1/matrix/exports', body),
        403,
      );
      await expectContract(
        route,
        await request(exporter, 'POST', '/admin/v1/matrix/exports', body, {}, unwiredApp),
        503,
      );
    });

    describe('chain-run requests, under the shared lock (the worker takes every pending request)', () => {
      let releaseLock: (() => Promise<void>) | undefined;
      const clearPending = () =>
        database.db.execute(
          sql`DELETE FROM job_run_requests WHERE job_name = ${CHAIN_JOB} AND status = 'pending'`,
        );
      beforeAll(async () => {
        releaseLock = await acquireSharedTablesLock(adminUrl);
        await clearPending();
      }, 120_000);
      afterAll(async () => {
        try {
          await clearPending();
        } finally {
          await releaseLock?.();
        }
      });

      test('202, 409 duplicate while pending, 422, 400, 401, 403, 503', async () => {
        const route = auditChainRunRequestRoute;
        const range = {
          from: new Date(Date.now() - 2 * DAY_MS).toISOString(),
          to: new Date(Date.now() - 60_000).toISOString(),
        };
        await expectContract(
          route,
          await request(verifier, 'POST', '/admin/v1/audit/chain-runs', range),
          202,
        );
        await expectContract(
          route,
          await request(verifier, 'POST', '/admin/v1/audit/chain-runs', range),
          409,
        );
        await expectContract(
          route,
          await request(verifier, 'POST', '/admin/v1/audit/chain-runs', {
            from: range.to,
            to: range.from,
          }),
          422,
        );
        await expectContract(
          route,
          await request(verifier, 'POST', '/admin/v1/audit/chain-runs', range, {
            'idempotency-key': '',
          }),
          400,
        );
        await expectContract(
          route,
          await request(nobody, 'POST', '/admin/v1/audit/chain-runs', range),
          401,
        );
        await expectContract(
          route,
          await request(bare, 'POST', '/admin/v1/audit/chain-runs', range),
          403,
        );
        await expectContract(
          route,
          await request(verifier, 'POST', '/admin/v1/audit/chain-runs', range, {}, unwiredApp),
          503,
        );
      });
    });
  });

  describe("exports: one's own, and its download link", () => {
    const makeExport = async (
      owner: Who,
      values: Partial<typeof adminExports.$inferInsert> = {},
    ) => {
      const [row] = await withAdminTx(database, (tx) =>
        tx
          .insert(adminExports)
          .values({
            requestedBy: owner.adminId,
            permissionKey: 'audit.export',
            module: 'A07',
            kind: 'audit_log',
            format: 'csv',
            filters: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' },
            ...values,
          })
          .returning({ id: adminExports.id }),
      );
      return row!.id;
    };
    const ready = (hours = 24) => ({
      status: 'ready' as const,
      storageKey: `audit/${run}.csv`,
      rowCount: 2,
      bytes: 10,
      expiresAt: new Date(Date.now() + hours * 3_600_000),
    });

    test("GET one: 200 the owner's, 404 another's or unknown, 422 malformed, 401, 503", async () => {
      const route = adminExportRoute;
      const id = await makeExport(exporter);
      await expectContract(route, await request(exporter, 'GET', `/admin/v1/exports/${id}`), 200);
      await expectContract(route, await request(reader, 'GET', `/admin/v1/exports/${id}`), 404);
      await expectContract(
        route,
        await request(exporter, 'GET', `/admin/v1/exports/${UNKNOWN}`),
        404,
      );
      await expectContract(
        route,
        await request(exporter, 'GET', '/admin/v1/exports/not-a-uuid'),
        422,
      );
      await expectContract(route, await request(nobody, 'GET', `/admin/v1/exports/${id}`), 401);
      await expectContract(
        route,
        await request(exporter, 'GET', `/admin/v1/exports/${id}`, undefined, {}, unwiredApp),
        503,
      );
    });

    test('download link: 200 within the row and the key, 409 not ready, 410 expired, 403 permission and step-up, 404, 200 with no key, 401, 503; the link itself is never read', async () => {
      const route = adminExportDownloadLinkRoute;
      const readyId = await makeExport(exporter, ready());
      const ok = (await expectContract(
        route,
        await request(exporter, 'POST', `/admin/v1/exports/${readyId}/download-link`),
        200,
      )) as { expires_at: string };
      // P-1043 (TRX-819): at most admin.export_link_ttl_minutes (60), whatever the file has left.
      expect(new Date(ok.expires_at).getTime()).toBeLessThanOrEqual(Date.now() + 61 * 60_000);
      const queued = await makeExport(exporter);
      await expectContract(
        route,
        await request(exporter, 'POST', `/admin/v1/exports/${queued}/download-link`),
        409,
      );
      const past = await makeExport(exporter, ready(-1));
      await expectContract(
        route,
        await request(exporter, 'POST', `/admin/v1/exports/${past}/download-link`),
        410,
      );
      // The owner no longer holds the export's permission: 403 permission, named.
      const ownedByBare = await makeExport(bare, ready());
      const refused = (await expectContract(
        route,
        await request(bare, 'POST', `/admin/v1/exports/${ownedByBare}/download-link`),
        403,
      )) as { reason: string; permission?: string };
      expect(refused).toMatchObject({ reason: 'permission', permission: 'audit.export' });
      const staleOwn = await makeExport(staleExporter, ready());
      await expectContract(
        route,
        await request(staleExporter, 'POST', `/admin/v1/exports/${staleOwn}/download-link`),
        403,
      );
      await expectContract(
        route,
        await request(reader, 'POST', `/admin/v1/exports/${readyId}/download-link`),
        404,
      );
      // P-1043 (TRX-819): no Idempotency-Key is required (each call signs a new link).
      await expectContract(
        route,
        await request(exporter, 'POST', `/admin/v1/exports/${readyId}/download-link`, undefined, {
          'idempotency-key': '',
        }),
        200,
      );
      await expectContract(
        route,
        await request(nobody, 'POST', `/admin/v1/exports/${readyId}/download-link`),
        401,
      );
      await expectContract(
        route,
        await request(
          exporter,
          'POST',
          `/admin/v1/exports/${readyId}/download-link`,
          undefined,
          {},
          unwiredApp,
        ),
        503,
      );
    });
  });
});

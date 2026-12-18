import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards, createMemberGuards, type AccountStatus } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { DEFAULT_DOWNLOAD_URL_SECONDS } from '../../platform/storage';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { remoteValueProblem } from '../platform-config';
import {
  createAdminExportStore,
  createMemberExports,
  postgresMemberExportStore,
  type MemberExportSigner,
} from './index';

// MOD-16-API-03 on PostgreSQL (P-0627, TRX-411; coordinator rulings of 16 Dec 2026, Q1–Q7; TRX-005;
// TRX-063): plan rule 11 through the member routes as app_api under row-level security
// (DATABASE_URL), the download stamp through migration 0197's definer, and A36 Exports through the
// app as the admin API. The object store is a recording signer: no file is built (MOD-16-WRK-01).
// Every member, request, hold and admin is made here and removed afterwards; the audit rows stay
// (append-only); no seeded row or setting is changed.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
const ready = Boolean(adminUrl && memberUrl);

const SIGNED = 'https://exports.example.test/object?X-Amz-Signature=integration';

describe.skipIf(!ready)(
  'the member data export and A36 Exports on PostgreSQL (MOD-16-API-03)',
  () => {
    let database: Database;
    let member: Database;
    let access: AdminAccess;
    let app: ReturnType<typeof createApp>;
    let unstored: ReturnType<typeof createApp>;
    const run = String(100_000 + Math.floor(Math.random() * 899_999));
    const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
    const admins: string[] = [];
    const roleIds: string[] = [];
    const users: string[] = [];
    /** Members inside the 5-minute re-auth window (the `M+` check). */
    const recent = new Set<string>();
    const signed: { key: string; seconds: number }[] = [];

    interface Who {
      adminId: string;
      sessionId: string;
      cookie: string;
    }
    let officer: Who;
    let bare: Who;

    const role = async (name: string, permissions: string[]) => {
      const id = await withAdminTx(database, async (tx) => {
        const [row] = await tx
          .insert(adminRoles)
          .values({
            key: `t_${name}_${letters}`,
            name: `Test ${name}`,
            description: 'exports test',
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

    const makeAdmin = async (label: string, roleId: string): Promise<Who> => {
      const adminId = await withAdminTx(database, async (tx) => {
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: `exports.${label}.${run}@1minit.com`,
            fullName: 'Synthetic Privacy Admin',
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
      admins.push(adminId);
      // `privacy.requests` asks for a fresh step-up ([SQL] seed): the session has one.
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date() })
          .where(eq(adminSessions.id, issued.sessionId)),
      );
      const cookie =
        sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
      return { adminId, sessionId: issued.sessionId, cookie };
    };

    const addMember = async (status: AccountStatus = 'active') => {
      const [row] = (await database.db.execute(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, onboarding_completed_at,
                         locale, country)
      VALUES (${`exports.${run}.${users.length}@example.test`}, 'Ada', ${status}::account_status_t,
              10, now(), 'en', 'NG')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
      users.push(row!.id);
      recent.add(row!.id);
      return row!.id;
    };

    /** Sets columns of a member's export row as the worker would (admin login, bypassing RLS). */
    const setRow = (id: string, assignments: ReturnType<typeof sql>) =>
      database.db.execute(
        sql`UPDATE data_export_requests SET ${assignments} WHERE id = ${id}::uuid`,
      );

    const stored = async (id: string) => {
      const [row] = (await database.db.execute(sql`
      SELECT status::text AS status, requested_on::text AS requested_on, downloaded_at,
             privacy_request_id::text AS privacy_request_id, error
        FROM data_export_requests WHERE id = ${id}::uuid`)) as unknown as Record<string, unknown>[];
      return row!;
    };

    const exportsOf = async (userId: string) =>
      (await database.db.execute(sql`
      SELECT id::text AS id, status::text AS status, privacy_request_id::text AS privacy_request_id
        FROM data_export_requests WHERE user_id = ${userId}::uuid
       ORDER BY requested_at`)) as unknown as Record<string, unknown>[];

    const openRequest = async (
      userId: string | null,
      values: { kind?: string; source?: string; verified?: boolean; status?: string } = {},
    ) => {
      const [row] = (await database.db.execute(sql`
      INSERT INTO privacy_requests (user_id, kind, due_at, source, identity_verified_at,
                                    contact_email, status)
      VALUES (${userId}::uuid, ${values.kind ?? 'access'}::privacy_request_t,
              now() + interval '30 days', ${values.source ?? 'web_form'},
              ${values.verified ? sql`now()` : sql`NULL`},
              ${userId ? null : `exports.${run}.contact@example.test`}, ${values.status ?? 'open'})
      RETURNING id::text AS id, public_ref`)) as unknown as { id: string; public_ref: string }[];
      return row!;
    };

    const audits = async (targetId: string) =>
      (
        await database.db
          .select({ action: adminAuditLog.action, reason: adminAuditLog.reason })
          .from(adminAuditLog)
          .where(eq(adminAuditLog.targetId, targetId))
          .orderBy(asc(adminAuditLog.id))
      ).map((row) => row.action);

    const asMember =
      (target: ReturnType<typeof createApp>) =>
      (userId: string, method: string, path: string, key: string | null = crypto.randomUUID()) =>
        target.request(`/v1${path}`, {
          method,
          headers: {
            authorization: `Bearer ${userId}`,
            'cf-connecting-ip': '203.0.113.7',
            ...(key ? { 'idempotency-key': key } : {}),
          },
        });
    let memberCall: ReturnType<typeof asMember>;
    let unstoredCall: ReturnType<typeof asMember>;

    const adminCall = (who: Who, method: string, path: string, body?: unknown) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          cookie: who.cookie,
          'cf-connecting-ip': '203.0.113.9',
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
    const REASON = { reason: 'a synthetic data request for the test' };

    beforeAll(async () => {
      database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
      member = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 2 });
      access = createAdminAccess({ appEnv: 'local', database });
      officer = await makeAdmin('officer', await role('dpo', ['privacy.requests']));
      bare = await makeAdmin('bare', await role('reader', ['users.read']));
      // The bearer token is the member's id; the account status is read from the database, as the
      // real guard does (the guard's own rules are platform/auth's tests).
      const memberGuards = createMemberGuards({
        tokens: {
          verify: (token) =>
            Promise.resolve(
              users.includes(token)
                ? { memberId: token, sessionId: crypto.randomUUID(), clientKind: 'app' }
                : null,
            ),
        },
        denyList: { isDenied: () => Promise.resolve(false) },
        recentAuth: { isRecent: (p) => Promise.resolve(recent.has(p.memberId)) },
        accountStatus: {
          statusOf: async (id) => {
            const [row] = (await database.db.execute(
              sql`SELECT status::text AS status FROM users WHERE id = ${id}::uuid`,
            )) as unknown as { status: AccountStatus }[];
            return row?.status ?? null;
          },
        },
      });
      const sign: MemberExportSigner = (key, seconds) => {
        signed.push({ key, seconds });
        return { url: SIGNED };
      };
      const build = (withStorage: boolean) => {
        const base = testAppDeps();
        return createApp({
          ...base,
          surfaces: {
            ...base.surfaces,
            auth: { member: memberGuards, admin: createAdminGuards(access.ports) },
            adminAccess: { readMe: access.readMe },
            memberExports: createMemberExports({
              store: postgresMemberExportStore(member),
              sign: withStorage ? sign : null,
              linkSeconds: DEFAULT_DOWNLOAD_URL_SECONDS,
            }),
            privacyExports: createAdminExportStore(database),
          },
        });
      };
      app = build(true);
      unstored = build(false);
      memberCall = asMember(app);
      unstoredCall = asMember(unstored);
    });

    afterAll(async () => {
      await withSharedTablesLock(
        () =>
          withAdminTx(database, async (tx) => {
            if (users.length > 0) {
              const list = `{${users.join(',')}}`;
              await tx.execute(sql`DELETE FROM legal_holds WHERE scope_id = ANY(${list}::uuid[])`);
              await tx.execute(
                sql`DELETE FROM data_export_requests WHERE user_id = ANY(${list}::uuid[])`,
              );
              await tx.execute(
                sql`DELETE FROM privacy_requests WHERE user_id = ANY(${list}::uuid[])`,
              );
              await tx.execute(sql`DELETE FROM users WHERE id = ANY(${list}::uuid[])`);
            }
            await tx.execute(
              sql`DELETE FROM privacy_requests
                 WHERE contact_email = ${`exports.${run}.contact@example.test`}`,
            );
            await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
            await tx
              .delete(adminRolePermissions)
              .where(inArray(adminRolePermissions.roleId, roleIds));
            await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
            await tx
              .update(adminSessions)
              .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
              .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
          }),
        adminUrl,
      );
      await Promise.all([database.close(), member.close()]);
    });

    // ---- member: request and status (rule 11) ---------------------------------------------------

    test('rule 11: the request needs a re-authentication within 5 minutes (403 reauth_required)', async () => {
      const id = await addMember();
      recent.delete(id);
      const res = await memberCall(id, 'POST', '/me/export');
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ reason: 'reauth_required' });
      expect(await exportsOf(id)).toEqual([]);
    });

    test('rule 11: 202 with the row, then GET shows it requested; never the storage key', async () => {
      const id = await addMember();
      expect((await memberCall(id, 'GET', '/me/export', null)).status).toBe(404);
      const res = await memberCall(id, 'POST', '/me/export');
      expect(res.status).toBe(202);
      const made = await json(res);
      expect(made).toMatchObject({ status: 'requested', ready_at: null, downloaded_at: null });
      expect(Object.keys(made).sort()).toEqual([
        'downloaded_at',
        'id',
        'link_expires_at',
        'ready_at',
        'requested_at',
        'requested_on',
        'status',
      ]);
      const read = await memberCall(id, 'GET', '/me/export', null);
      expect(read.status).toBe(200);
      expect(await json(read)).toEqual(made);
    });

    test('rule 11: a second request the same day is 429 with the next allowed time; the next day is allowed', async () => {
      const id = await addMember();
      expect((await memberCall(id, 'POST', '/me/export')).status).toBe(202);
      const second = await memberCall(id, 'POST', '/me/export');
      expect(second.status).toBe(429);
      const body = (await json(second)) as { reason: string; retry_after_seconds: number };
      expect(body.reason).toBe('rate_limited');
      expect(body.retry_after_seconds).toBeGreaterThan(0);
      expect(body.retry_after_seconds).toBeLessThanOrEqual(86_400);
      expect(second.headers.get('retry-after')).toBe(String(body.retry_after_seconds));
      expect(await exportsOf(id)).toHaveLength(1);
      // The day boundary: yesterday's request leaves today free.
      const [first] = await exportsOf(id);
      await setRow(first!.id as string, sql`requested_on = CURRENT_DATE - 1`);
      const next = await memberCall(id, 'POST', '/me/export');
      expect(next.status).toBe(202);
      expect(await exportsOf(id)).toHaveLength(2);
      expect((await json(await memberCall(id, 'GET', '/me/export', null))).id).toBe(
        (await json(next)).id,
      );
    });

    test('rule 11: an Idempotency-Key replay answers the first 202 and files nothing more', async () => {
      const id = await addMember();
      const key = crypto.randomUUID();
      const first = await memberCall(id, 'POST', '/me/export', key);
      const again = await memberCall(id, 'POST', '/me/export', key);
      expect(first.status).toBe(202);
      expect(again.status).toBe(202);
      expect(await json(again)).toEqual(await json(first));
      expect(await exportsOf(id)).toHaveLength(1);
      expect((await memberCall(id, 'POST', '/me/export', null)).status).toBe(400);
    });

    test('TRX-005: suspended and banned members may request and read their export', async () => {
      for (const status of ['suspended', 'banned'] as const) {
        const id = await addMember(status);
        expect((await memberCall(id, 'POST', '/me/export')).status).toBe(202);
        expect((await memberCall(id, 'GET', '/me/export', null)).status).toBe(200);
      }
    });

    test('row-level security: another member’s export is invisible', async () => {
      const owner = await addMember();
      const other = await addMember();
      expect((await memberCall(owner, 'POST', '/me/export')).status).toBe(202);
      expect((await memberCall(other, 'GET', '/me/export', null)).status).toBe(404);
      const [mine] = await exportsOf(owner);
      const seen = await withMemberTx(member, other, (tx) =>
        tx.execute(sql`SELECT id FROM data_export_requests WHERE id = ${mine!.id as string}::uuid`),
      );
      expect([...(seen as unknown as unknown[])]).toEqual([]);
    });

    // ---- member: the download link (ruling Q1) --------------------------------------------------

    const readyExport = async (id: string, linkFromNow: ReturnType<typeof sql>) => {
      expect((await memberCall(id, 'POST', '/me/export')).status).toBe(202);
      const [row] = await exportsOf(id);
      await setRow(
        row!.id as string,
        sql`status = 'ready', ready_at = now() - interval '1 hour',
          storage_key = ${`exports/it-${run}-${id}.zip`}, bytes = 2048,
          link_expires_at = now() + ${linkFromNow}`,
      );
      return row!.id as string;
    };

    test('Q1: the link needs a re-authentication; then a signed link of at most 300 s, downloaded_at set once', async () => {
      const id = await addMember();
      const exportId = await readyExport(id, sql`interval '2 days'`);
      recent.delete(id);
      expect((await memberCall(id, 'POST', '/me/export/download-link', null)).status).toBe(403);
      recent.add(id);
      const before = signed.length;
      const res = await memberCall(id, 'POST', '/me/export/download-link', null);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const link = (await json(res)) as { url: string; expires_at: string };
      expect(link.url).toBe(SIGNED);
      expect(signed[before]).toEqual({ key: `exports/it-${run}-${id}.zip`, seconds: 300 });
      expect(new Date(link.expires_at).getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
      const first = (await stored(exportId)).downloaded_at as Date;
      expect(first).not.toBeNull();

      // No Idempotency-Key (coordinator ruling, 16 Dec 2026): a second call mints a second link.
      const again = await memberCall(id, 'POST', '/me/export/download-link', null);
      expect(again.status).toBe(200);
      expect(signed.length).toBe(before + 2);
      expect(await json(again)).toMatchObject({ url: SIGNED });
      expect(new Date((await stored(exportId)).downloaded_at as Date).getTime()).toBe(
        new Date(first).getTime(),
      );
      // GET shows the ready row and its first download; still no storage key.
      const read = await memberCall(id, 'GET', '/me/export', null);
      const text = await read.text();
      expect(text).not.toContain('storage_key');
      expect(text).not.toContain(`exports/it-${run}`);
      expect(JSON.parse(text)).toMatchObject({ status: 'ready' });
    });

    test('Q1: the link never outlives link_expires_at', async () => {
      const id = await addMember();
      await readyExport(id, sql`interval '90 seconds'`);
      const before = signed.length;
      const res = await memberCall(id, 'POST', '/me/export/download-link', null);
      expect(res.status).toBe(200);
      const seconds = signed[before]!.seconds;
      expect(seconds).toBeGreaterThan(0);
      expect(seconds).toBeLessThanOrEqual(90);
      const link = (await json(res)) as { expires_at: string };
      expect(new Date(link.expires_at).getTime()).toBeLessThanOrEqual(Date.now() + 90_000);
    });

    test('Q1: 409 not ready, 410 expired (status or past the link), 404 none, 503 without storage', async () => {
      const none = await addMember();
      expect((await memberCall(none, 'POST', '/me/export/download-link', null)).status).toBe(404);

      const waiting = await addMember();
      expect((await memberCall(waiting, 'POST', '/me/export')).status).toBe(202);
      const notReady = await memberCall(waiting, 'POST', '/me/export/download-link', null);
      expect(notReady.status).toBe(409);
      expect(await json(notReady)).toMatchObject({ reason: 'illegal_state' });

      const past = await addMember();
      const pastId = await readyExport(past, sql`interval '-1 minute'`);
      const gone = await memberCall(past, 'POST', '/me/export/download-link', null);
      expect(gone.status).toBe(410);
      expect(await json(gone)).toMatchObject({ reason: 'expired' });
      await setRow(pastId, sql`status = 'expired', storage_key = NULL`);
      expect((await memberCall(past, 'POST', '/me/export/download-link', null)).status).toBe(410);
      expect((await stored(pastId)).downloaded_at).toBeNull();

      const fine = await addMember();
      const fineId = await readyExport(fine, sql`interval '1 day'`);
      expect((await unstoredCall(fine, 'POST', '/me/export/download-link', null)).status).toBe(503);
      expect((await stored(fineId)).downloaded_at).toBeNull();
    });

    // ---- A36 Exports (rulings Q2–Q4, TRX-063) --------------------------------------------------

    test('A36: the list shows the export fields and the request reference, never the storage key; reads are not audited', async () => {
      const id = await addMember();
      const exportId = await readyExport(id, sql`interval '1 day'`);
      const request = await openRequest(id, { verified: true });
      await setRow(exportId, sql`privacy_request_id = ${request.id}::uuid`);
      const res = await adminCall(officer, 'GET', '/privacy/exports?status=ready&limit=100');
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain('storage_key');
      expect(text).not.toContain(`exports/it-${run}`);
      const page = JSON.parse(text) as { items: Record<string, unknown>[] };
      expect(page.items.every((item) => item.status === 'ready')).toBe(true);
      // Newest request first: the row made just now is on the first page.
      expect(page.items.find((i) => i.id === exportId)).toMatchObject({
        user_id: id,
        bytes: '2048',
        privacy_request_id: request.id,
        privacy_request_ref: request.public_ref,
      });
      expect(await audits(exportId)).toEqual([]);
    });

    test('A36 create: held for an unverified web-form or e-mail request, requested once verified or from the app; audited', async () => {
      const cases = [
        { source: 'web_form', verified: false, status: 'held' },
        { source: 'email', verified: false, status: 'held' },
        { source: 'web_form', verified: true, status: 'requested' },
        { source: 'app', verified: false, status: 'requested' },
      ];
      for (const c of cases) {
        const id = await addMember();
        const request = await openRequest(id, { source: c.source, verified: c.verified });
        const res = await adminCall(
          officer,
          'POST',
          `/privacy/requests/${request.id}/export`,
          REASON,
        );
        expect(res.status).toBe(201);
        const made = await json(res);
        expect(made).toMatchObject({
          user_id: id,
          status: c.status,
          privacy_request_id: request.id,
          privacy_request_ref: request.public_ref,
        });
        expect(await audits(made.id as string)).toEqual(['privacy.export.create']);
      }
    });

    test('A36 create: a live legal hold on the member does not stop the export (TRX-063)', async () => {
      const id = await addMember();
      await database.db.execute(sql`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
      VALUES ('user', ${id}::uuid, 'synthetic hold for the test', ${officer.adminId}::uuid,
              now() + interval '30 days', 'live')`);
      const request = await openRequest(id, { kind: 'export', source: 'app' });
      const res = await adminCall(
        officer,
        'POST',
        `/privacy/requests/${request.id}/export`,
        REASON,
      );
      expect(res.status).toBe(201);
      expect(await json(res)).toMatchObject({ status: 'requested' });
    });

    test('A36 create: no member 409, another kind 409, unknown 404; nothing written', async () => {
      const anonymous = await openRequest(null, { kind: 'access' });
      const none = await adminCall(
        officer,
        'POST',
        `/privacy/requests/${anonymous.id}/export`,
        REASON,
      );
      expect(none.status).toBe(409);
      expect(await json(none)).toMatchObject({ reason: 'illegal_state' });
      const id = await addMember();
      const rectify = await openRequest(id, { kind: 'rectify' });
      expect(
        (await adminCall(officer, 'POST', `/privacy/requests/${rectify.id}/export`, REASON)).status,
      ).toBe(409);
      expect(
        (
          await adminCall(
            officer,
            'POST',
            `/privacy/requests/${crypto.randomUUID()}/export`,
            REASON,
          )
        ).status,
      ).toBe(404);
      expect(await exportsOf(id)).toEqual([]);
    });

    test('A36 create: a completed or rejected request is 409 and no export row is made (coordinator, 16 Dec 2026)', async () => {
      for (const status of ['completed', 'rejected']) {
        const id = await addMember();
        const request = await openRequest(id, { kind: 'access', source: 'app', status });
        const res = await adminCall(
          officer,
          'POST',
          `/privacy/requests/${request.id}/export`,
          REASON,
        );
        expect(res.status).toBe(409);
        expect(await json(res)).toMatchObject({ reason: 'illegal_state' });
        expect(await exportsOf(id)).toEqual([]);
      }
    });

    test('A36 create (Q4): the member’s export of today is linked to the request, not a second row', async () => {
      const id = await addMember();
      expect((await memberCall(id, 'POST', '/me/export')).status).toBe(202);
      const request = await openRequest(id, { kind: 'export', source: 'email' });
      const res = await adminCall(
        officer,
        'POST',
        `/privacy/requests/${request.id}/export`,
        REASON,
      );
      expect(res.status).toBe(200);
      const rows = await exportsOf(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'requested', privacy_request_id: request.id });
      expect(await audits(rows[0]!.id as string)).toEqual(['privacy.export.create']);
      // Today's row now serves that request: another request the same day is refused.
      const second = await openRequest(id, { kind: 'access', source: 'email' });
      expect(
        (await adminCall(officer, 'POST', `/privacy/requests/${second.id}/export`, REASON)).status,
      ).toBe(409);
    });

    test('A36 retry: only failed → requested with the error cleared, audited; any other state 409', async () => {
      const id = await addMember();
      expect((await memberCall(id, 'POST', '/me/export')).status).toBe(202);
      const [row] = await exportsOf(id);
      const exportId = row!.id as string;
      expect(
        (await adminCall(officer, 'POST', `/privacy/exports/${exportId}/retry`, REASON)).status,
      ).toBe(409);
      await setRow(exportId, sql`status = 'failed', error = 'synthetic build failure'`);
      const res = await adminCall(officer, 'POST', `/privacy/exports/${exportId}/retry`, REASON);
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ status: 'requested', error: null });
      expect(await stored(exportId)).toMatchObject({ status: 'requested', error: null });
      expect(await audits(exportId)).toEqual(['privacy.export.retry']);
      expect(
        (await adminCall(officer, 'POST', `/privacy/exports/${crypto.randomUUID()}/retry`, REASON))
          .status,
      ).toBe(404);
    });

    test('A36: 403 without privacy.requests, on the read and on both writes', async () => {
      const id = await addMember();
      const request = await openRequest(id);
      expect((await adminCall(bare, 'GET', '/privacy/exports')).status).toBe(403);
      expect(
        (await adminCall(bare, 'POST', `/privacy/requests/${request.id}/export`, REASON)).status,
      ).toBe(403);
      expect(
        (await adminCall(bare, 'POST', `/privacy/exports/${crypto.randomUUID()}/retry`, REASON))
          .status,
      ).toBe(403);
      expect(await exportsOf(id)).toEqual([]);
    });

    test('migration 0197 (b): A31 refuses 8 days for export.link_valid_days and accepts 7', async () => {
      const [row] = (await database.db.execute(sql`
      SELECT value_type, min_value, max_value FROM remote_config
       WHERE key = 'export.link_valid_days'`)) as unknown as {
        value_type: string;
        min_value: unknown;
        max_value: unknown;
      }[];
      expect(remoteValueProblem(row!, 8)).toBe('At most 7');
      expect(remoteValueProblem(row!, 0)).toBe('At least 1');
      expect(remoteValueProblem(row!, 7)).toBeNull();
    });
  },
);

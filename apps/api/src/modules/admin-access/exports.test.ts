import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminAuditLog,
  adminExports,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { startLocalS3 } from '@1minitman/storage/testing';
import { and, eq, inArray } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { hashPassword } from '../../platform/passwords';
import { testAppDeps } from '../../platform/observability/test-support';
import { createR2Storage } from '../../platform/storage';
import {
  clampExportLinkMinutes,
  createExports,
  createExportScopeChecks,
  type ExportScopeSubject,
  type ExportsRepository,
  type LockedExport,
} from './application/exports';
import type { Scope } from './domain/scope';
import { adminCookieName, createAdminAccess } from './index';

// Console exports (GAP-MOD01-05 (d), rule 40, TRX-118): the caller's own files, and a link that
// never outlives the file. P-1043 (TRX-819): the link lives min(`admin.export_link_ttl_minutes`,
// the file's time left), each call signs a new one (no Idempotency-Key), and a scoped holder gets
// it only through the export's page check. Links are signed for the local S3 stand-in, never R2.

const HOUR_MS = 3_600_000;
const authority = {
  caller: { ip: null, userAgent: null, requestId: 'r' },
  adminId: 'a',
  sessionId: 's',
};

describe('the download link without a database', () => {
  const at = new Date('2026-12-08T12:00:00Z');
  const GLOBAL: Scope[] = [{ kind: 'global', value: null }];
  const withRow = (
    row: Partial<LockedExport> | null,
    options: {
      ttl?: unknown;
      scopes?: Scope[];
      subject?: Partial<ExportScopeSubject>;
      checks?: ReturnType<typeof createExportScopeChecks>;
    } = {},
  ) => {
    let counted = 0;
    const repository = {
      scopeSubjectOf: () =>
        Promise.resolve(
          row
            ? {
                permissionKey: 'audit.export',
                module: 'A07',
                kind: 'audit_log',
                filters: {},
                ...options.subject,
              }
            : null,
        ),
      linkTtlMinutes: () => Promise.resolve('ttl' in options ? options.ttl : 60),
      recordDownload: (
        _authority: unknown,
        _id: string,
        decide: (row: LockedExport) => unknown,
      ) => {
        if (!row) return Promise.resolve(null);
        const result = decide({
          status: 'ready',
          permissionKey: 'audit.export',
          module: 'A07',
          storageKey: 'audit/x.csv',
          expiresAt: new Date(at.getTime() + HOUR_MS),
          ...row,
        });
        counted += 1;
        return Promise.resolve(result);
      },
    } as unknown as ExportsRepository;
    const signed: number[] = [];
    const exports = createExports({
      repository,
      sign: (key, seconds) => {
        signed.push(seconds);
        return { url: `https://store.example/${key}` };
      },
      scopesOf: () => Promise.resolve(options.scopes ?? GLOBAL),
      ...(options.checks ? { scopeChecks: options.checks } : {}),
      now: () => at,
    });
    return { exports, signed, counted: () => counted };
  };

  test('signed for the time the file has left, and ending with it', async () => {
    const { exports, signed, counted } = withRow({});
    const link = await exports.downloadLink(authority, 'x');
    expect(signed).toEqual([3600]);
    expect(link).toEqual({
      url: 'https://store.example/audit/x.csv',
      expiresAt: new Date(at.getTime() + HOUR_MS),
    });
    expect(counted()).toBe(1);
  });

  test('P-1043 (TRX-819): the link lives admin.export_link_ttl_minutes when the file has longer, and ends with the file when it has less', async () => {
    const long = withRow({ expiresAt: new Date(at.getTime() + 24 * HOUR_MS) }, { ttl: 15 });
    expect(await long.exports.downloadLink(authority, 'x')).toEqual({
      url: 'https://store.example/audit/x.csv',
      expiresAt: new Date(at.getTime() + 15 * 60_000),
    });
    expect(long.signed).toEqual([900]);
    const short = withRow({ expiresAt: new Date(at.getTime() + 10 * 60_000) }, { ttl: 60 });
    expect((await short.exports.downloadLink(authority, 'x')).expiresAt).toEqual(
      new Date(at.getTime() + 10 * 60_000),
    );
    expect(short.signed).toEqual([600]);
  });

  test('P-1043 (TRX-819): the key is held to 5..60 minutes in code; a value that is not a number reads as 60', async () => {
    expect(clampExportLinkMinutes(30)).toBe(30);
    expect(clampExportLinkMinutes(30.9)).toBe(30);
    expect(clampExportLinkMinutes(1)).toBe(5);
    expect(clampExportLinkMinutes(0)).toBe(5);
    expect(clampExportLinkMinutes(-3)).toBe(5);
    expect(clampExportLinkMinutes(1440)).toBe(60);
    for (const odd of [null, undefined, '30', Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(clampExportLinkMinutes(odd)).toBe(60);
    }
    const unset = withRow({ expiresAt: new Date(at.getTime() + 24 * HOUR_MS) }, { ttl: null });
    await unset.exports.downloadLink(authority, 'x');
    expect(unset.signed).toEqual([3600]);
    const huge = withRow({ expiresAt: new Date(at.getTime() + 24 * HOUR_MS) }, { ttl: 1440 });
    await huge.exports.downloadLink(authority, 'x');
    expect(huge.signed).toEqual([3600]);
  });

  test('P-1043 (TRX-819): below global scope, only the page check opens the link; no check, a failed check or no scope is not_found, none counted', async () => {
    const country: Scope[] = [{ kind: 'country', value: 'GH' }];
    const seen: unknown[] = [];
    const checks = createExportScopeChecks();
    checks.register('A09', (input) => {
      seen.push(input);
      return Promise.resolve(input.subject.filters.ok === true);
    });
    expect(() => checks.register('A09', () => Promise.resolve(true))).toThrow();
    const subject = { permissionKey: 'users.export', module: 'A09', kind: 'members' };

    const inside = withRow(
      {},
      { scopes: country, checks, subject: { ...subject, filters: { ok: true } } },
    );
    expect((await inside.exports.downloadLink(authority, 'x')).url).toBe(
      'https://store.example/audit/x.csv',
    );
    expect(inside.counted()).toBe(1);
    expect(seen).toEqual([
      {
        adminId: 'a',
        scopes: country,
        subject: { ...subject, filters: { ok: true } },
      },
    ]);

    for (const refused of [
      withRow({}, { scopes: country, checks, subject: { ...subject, filters: { ok: false } } }),
      // A page with no check: a narrower grant never opens it.
      withRow({}, { scopes: country, checks, subject: { ...subject, module: 'A07' } }),
      withRow({}, { scopes: country, subject }),
      withRow({}, { scopes: [], checks, subject: { ...subject, filters: { ok: true } } }),
    ]) {
      await expect(refused.exports.downloadLink(authority, 'x')).rejects.toMatchObject({
        code: 'not_found',
      });
      expect(refused.counted()).toBe(0);
      expect(refused.signed).toEqual([]);
    }
    // A global grant needs no check.
    const global = withRow({}, { subject: { ...subject, module: 'A07' } });
    await global.exports.downloadLink(authority, 'x');
    expect(global.counted()).toBe(1);
  });

  test('not ready is illegal_state; expired, or ready past its life, is expired; none counted', async () => {
    for (const status of ['queued', 'building', 'failed'] as const) {
      const { exports, counted } = withRow({ status, storageKey: null, expiresAt: null });
      await expect(exports.downloadLink(authority, 'x')).rejects.toMatchObject({
        code: 'illegal_state',
      });
      expect(counted()).toBe(0);
    }
    const expired = withRow({ status: 'expired', storageKey: null });
    await expect(expired.exports.downloadLink(authority, 'x')).rejects.toMatchObject({
      code: 'expired',
    });
    const late = withRow({ expiresAt: new Date(at.getTime() + 500) });
    await expect(late.exports.downloadLink(authority, 'x')).rejects.toMatchObject({
      code: 'expired',
    });
    expect(late.signed).toEqual([]);
  });

  test('none of mine is not_found; no storage is dependency_unavailable', async () => {
    await expect(withRow(null).exports.downloadLink(authority, 'x')).rejects.toMatchObject({
      code: 'not_found',
    });
    const unsigned = createExports({ repository: {} as ExportsRepository, sign: null });
    await expect(unsigned.downloadLink(authority, 'x')).rejects.toMatchObject({
      code: 'dependency_unavailable',
    });
  });
});

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('console exports on PostgreSQL (GAP-MOD01-05 (d))', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let access: ReturnType<typeof createAdminAccess>;
  const s3 = startLocalS3();
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const roles: string[] = [];
  let passwordHash = '';
  let ip = 0;

  const makeAdmin = async (label: string, permissions: string[]) =>
    withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Export Admin',
          displayName: `${label} ${run}`,
          status: 'active',
          passwordHash,
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      admins.push(user!.id);
      const [factor] = await tx
        .insert(adminMfaFactors)
        .values({
          adminId: user!.id,
          kind: 'totp',
          label: 'Phone',
          totpSecretEnc: new Uint8Array(48),
          confirmedAt: new Date(),
        })
        .returning({ id: adminMfaFactors.id });
      if (permissions.length > 0) {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `t_exp_${label}_${run}`.replace(/[^a-z_]/g, (ch) =>
              /[0-9]/.test(ch) ? String.fromCharCode(97 + Number(ch)) : '_',
            ),
            name: 'Test exports',
            description: 'Synthetic role for export tests',
          })
          .returning({ id: adminRoles.id });
        roles.push(role!.id);
        await tx
          .insert(adminRolePermissions)
          .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
        await tx.insert(adminUserRoles).values({ adminId: user!.id, roleId: role!.id });
      }
      return { adminId: user!.id, factorId: factor!.id };
    });

  const sessionOf = async (admin: { adminId: string; factorId: string }, fresh = true) => {
    const issued = await access.sessions.issue({
      adminId: admin.adminId,
      mfaFactorId: admin.factorId,
      idleMinutes: 30,
      verified: fresh,
    });
    return `${adminCookieName('local')}=${issued.token}`;
  };

  const send = (path: string, cookie: string, key?: string) =>
    app.request(`/admin/v1${path}`, {
      method: key === undefined ? 'GET' : 'POST',
      headers: {
        'cf-connecting-ip': `198.51.100.${++ip}`,
        cookie,
        ...(key ? { 'idempotency-key': key } : {}),
      },
    });
  const json = async <T>(res: Response) => (await res.json()) as T;

  /** An export of `adminId`, written as the build job leaves it. */
  const makeExport = async (
    adminId: string,
    values: Partial<typeof adminExports.$inferInsert> = {},
  ) => {
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminExports)
        .values({
          requestedBy: adminId,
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
  const ready = (id: string, hours = 24) => ({
    status: 'ready' as const,
    storageKey: `audit/${id}.csv`,
    rowCount: 2,
    bytes: 10,
    expiresAt: new Date(Date.now() + hours * HOUR_MS),
  });
  const counted = async (id: string) => {
    const [row] = await database.db
      .select({ count: adminExports.downloadCount, at: adminExports.downloadedAt })
      .from(adminExports)
      .where(eq(adminExports.id, id));
    return row!;
  };

  let owner: { adminId: string; factorId: string };
  let ownerCookie: string;
  let other: { adminId: string; factorId: string };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    const storage = createR2Storage({
      endpoint: s3.endpoint,
      accessKeyId: s3.credentials.accessKeyId,
      secretAccessKey: s3.credentials.secretAccessKey,
      buckets: {
        quarantine: 'q',
        originals: 'o',
        variants: 'v',
        exports: 'exports',
        backups: 'b',
      },
    });
    access = createAdminAccess({ appEnv: 'local', database, exportsStorage: storage });
    passwordHash = await hashPassword('a long synthetic passphrase');
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        idempotency: createMemoryIdempotencyStore(),
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, exports: access.exports },
      },
    });
    owner = await makeAdmin('exp_owner', ['audit.export']);
    ownerCookie = await sessionOf(owner);
    other = await makeAdmin('exp_other', ['audit.export']);
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminExports).where(inArray(adminExports.requestedBy, admins));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roles));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roles));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roles));
    });
    // The admins stay: their audit rows reference them, and the log cannot be deleted.
    await Promise.all([database.close(), s3.stop()]);
  });

  type Item = { id: string; status: string; row_count: string | null; download_count: number };
  type Page = { items: Item[]; next_cursor: string | null; has_more: boolean };

  test('the list and one export: mine only, newest first, by status', async () => {
    const first = await makeExport(owner.adminId);
    const second = await makeExport(owner.adminId, ready(crypto.randomUUID()));
    const theirs = await makeExport(other.adminId);

    const page = await json<Page>(await send('/exports?limit=25', ownerCookie));
    const ids = page.items.map((item) => item.id);
    expect(ids).toEqual([second, first]);
    expect(page.items[0]).toMatchObject({ status: 'ready', row_count: '2', download_count: 0 });

    const readyOnly = await json<Page>(await send('/exports?status=ready', ownerCookie));
    expect(readyOnly.items.map((item) => item.id)).toEqual([second]);
    expect(page).toMatchObject({ has_more: false, next_cursor: null });

    const one = await send(`/exports/${first}`, ownerCookie);
    expect(one.status).toBe(200);
    expect(await json(one)).toMatchObject({
      id: first,
      module: 'A07',
      kind: 'audit_log',
      status: 'queued',
      expires_at: null,
      error: null,
      downloaded_at: null,
    });
    expect((await send(`/exports/${theirs}`, ownerCookie)).status).toBe(404);
    expect((await send('/exports/not-a-uuid', ownerCookie)).status).toBe(422);
  });

  test('the link: a GET of the file, for admin.export_link_ttl_minutes and never past the file, counted and audited on every call (P-1043)', async () => {
    const id = await makeExport(owner.adminId);
    await withAdminTx(database, (tx) =>
      tx.update(adminExports).set(ready(id, 2)).where(eq(adminExports.id, id)),
    );
    s3.seed('exports', `audit/${id}.csv`, new TextEncoder().encode('a,b\r\n'), 'text/csv');
    const before = Date.now();
    // P-1043 (TRX-819): no Idempotency-Key is needed, and one sent is not used for a replay.
    const res = await send(`/exports/${id}/download-link`, ownerCookie, crypto.randomUUID());
    expect(res.status).toBe(200);
    // P-1043 (TRX-819): the signed URL is never kept by a cache.
    expect(res.headers.get('cache-control')).toBe('no-store');
    const link = await json<{ url: string; expires_at: string }>(res);
    const [stored] = await database.db
      .select({ expiresAt: adminExports.expiresAt })
      .from(adminExports)
      .where(eq(adminExports.id, id));
    // The file has two hours left; the link gets the seeded 60 minutes (migration 0322).
    const life = new Date(link.expires_at).getTime() - before;
    expect(life).toBeGreaterThanOrEqual(HOUR_MS - 1_000);
    expect(life).toBeLessThan(HOUR_MS + 5_000);
    expect(stored!.expiresAt!.getTime() - new Date(link.expires_at).getTime()).toBeGreaterThan(
      HOUR_MS - 5_000,
    );
    expect(new URL(link.url).searchParams.get('X-Amz-Expires')).toBe('3600');
    const file = await fetch(link.url);
    expect(file.status).toBe(200);
    expect(await file.text()).toBe('a,b\r\n');

    const after = await counted(id);
    expect(after.count).toBe(1);
    expect(after.at).not.toBeNull();
    const audits = await database.db
      .select({
        action: adminAuditLog.action,
        permissionKey: adminAuditLog.permissionKey,
        adminId: adminAuditLog.adminId,
      })
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.targetType, 'admin_export'), eq(adminAuditLog.targetId, id)));
    expect(audits).toEqual([
      { action: 'audit.export.download', permissionKey: 'audit.export', adminId: owner.adminId },
    ]);

    // A second call, with no key, signs its own link and is counted and audited again.
    const again = await app.request(`/admin/v1/exports/${id}/download-link`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': `198.51.100.${++ip}`, cookie: ownerCookie },
    });
    expect(again.status).toBe(200);
    expect((await counted(id)).count).toBe(2);
    const actions = await database.db
      .select({ action: adminAuditLog.action })
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.targetType, 'admin_export'), eq(adminAuditLog.targetId, id)));
    expect(actions).toHaveLength(2);

    // A file with ten minutes left: the link ends with the file.
    const soon = await makeExport(owner.adminId);
    await withAdminTx(database, (tx) =>
      tx
        .update(adminExports)
        .set({ ...ready(soon), expiresAt: new Date(Date.now() + 10 * 60_000) })
        .where(eq(adminExports.id, soon)),
    );
    const short = await send(`/exports/${soon}/download-link`, ownerCookie, crypto.randomUUID());
    expect(short.status).toBe(200);
    const seconds = Number(
      new URL((await json<{ url: string }>(short)).url).searchParams.get('X-Amz-Expires'),
    );
    expect(seconds).toBeGreaterThan(590);
    expect(seconds).toBeLessThanOrEqual(600);
  });

  test('the link to a permission matrix export (A05): counted and audited role.matrix.export.download', async () => {
    const id = await makeExport(owner.adminId, {
      module: 'A05',
      kind: 'role_matrix',
      ...ready(crypto.randomUUID()),
      storageKey: `roles/${crypto.randomUUID()}.csv`,
    });
    const [row] = await database.db
      .select({ key: adminExports.storageKey })
      .from(adminExports)
      .where(eq(adminExports.id, id));
    s3.seed('exports', row!.key!, new TextEncoder().encode('domain,permission\r\n'), 'text/csv');
    const res = await send(`/exports/${id}/download-link`, ownerCookie, crypto.randomUUID());
    expect(res.status).toBe(200);
    const file = await fetch((await json<{ url: string }>(res)).url);
    expect(await file.text()).toBe('domain,permission\r\n');
    expect((await counted(id)).count).toBe(1);
    const audits = await database.db
      .select({
        action: adminAuditLog.action,
        permissionKey: adminAuditLog.permissionKey,
        adminId: adminAuditLog.adminId,
      })
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.targetType, 'admin_export'), eq(adminAuditLog.targetId, id)));
    expect(audits).toEqual([
      {
        action: 'role.matrix.export.download',
        permissionKey: 'audit.export',
        adminId: owner.adminId,
      },
    ]);
  });

  test('the link to a billing (A19) or revenue (A23) export: audited by its page, under its own permission', async () => {
    const finance = await makeAdmin('exp_finance', ['billing.export', 'analytics.export']);
    const cookie = await sessionOf(finance);
    for (const [module, kind, permissionKey, folder, action] of [
      ['A19', 'billing_transactions', 'billing.export', 'billing', 'billing.export.download'],
      ['A23', 'revenue_daily', 'analytics.export', 'revenue', 'revenue.export.download'],
    ] as const) {
      const id = await makeExport(finance.adminId, { module, kind, permissionKey });
      const storageKey = `${folder}/${id}.csv`;
      await withAdminTx(database, (tx) =>
        tx
          .update(adminExports)
          .set({ ...ready(id), storageKey })
          .where(eq(adminExports.id, id)),
      );
      s3.seed('exports', storageKey, new TextEncoder().encode('id\r\n'), 'text/csv');
      const res = await send(`/exports/${id}/download-link`, cookie, crypto.randomUUID());
      expect(res.status).toBe(200);
      const file = await fetch((await json<{ url: string }>(res)).url);
      expect(await file.text()).toBe('id\r\n');
      expect((await counted(id)).count).toBe(1);
      const audits = await database.db
        .select({ action: adminAuditLog.action, permissionKey: adminAuditLog.permissionKey })
        .from(adminAuditLog)
        .where(and(eq(adminAuditLog.targetType, 'admin_export'), eq(adminAuditLog.targetId, id)));
      expect(audits).toEqual([{ action, permissionKey }]);
    }
  });

  test('the link to an A35 research export: audited research.export.download, under research.manage (P-0963)', async () => {
    const researcher = await makeAdmin('exp_research', ['research.manage']);
    const cookie = await sessionOf(researcher);
    const id = await makeExport(researcher.adminId, {
      module: 'A35',
      kind: 'research_sessions',
      permissionKey: 'research.manage',
    });
    const storageKey = `research/${id}.csv`;
    await withAdminTx(database, (tx) =>
      tx
        .update(adminExports)
        .set({ ...ready(id), storageKey })
        .where(eq(adminExports.id, id)),
    );
    s3.seed('exports', storageKey, new TextEncoder().encode('study_code\r\n'), 'text/csv');
    const res = await send(`/exports/${id}/download-link`, cookie, crypto.randomUUID());
    expect(res.status).toBe(200);
    expect(await (await fetch((await json<{ url: string }>(res)).url)).text()).toBe(
      'study_code\r\n',
    );
    const audits = await database.db
      .select({ action: adminAuditLog.action, permissionKey: adminAuditLog.permissionKey })
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.targetType, 'admin_export'), eq(adminAuditLog.targetId, id)));
    expect(audits).toEqual([
      { action: 'research.export.download', permissionKey: 'research.manage' },
    ]);
  });

  test('the link to an A34 analytics export: audited analytics.export.download, under analytics.export (P-0965)', async () => {
    const analyst = await makeAdmin('exp_analytics', ['analytics.export']);
    const cookie = await sessionOf(analyst);
    const id = await makeExport(analyst.adminId, {
      module: 'A34',
      kind: 'analytics',
      permissionKey: 'analytics.export',
    });
    const storageKey = `analytics/${id}.csv`;
    await withAdminTx(database, (tx) =>
      tx
        .update(adminExports)
        .set({ ...ready(id), storageKey })
        .where(eq(adminExports.id, id)),
    );
    s3.seed('exports', storageKey, new TextEncoder().encode('tab\r\n'), 'text/csv');
    const res = await send(`/exports/${id}/download-link`, cookie, crypto.randomUUID());
    expect(res.status).toBe(200);
    expect(await (await fetch((await json<{ url: string }>(res)).url)).text()).toBe('tab\r\n');
    const audits = await database.db
      .select({ action: adminAuditLog.action, permissionKey: adminAuditLog.permissionKey })
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.targetType, 'admin_export'), eq(adminAuditLog.targetId, id)));
    expect(audits).toEqual([
      { action: 'analytics.export.download', permissionKey: 'analytics.export' },
    ]);
  });

  test('P-1043 (TRX-819): a grant below global of a page with no scope check is answered 404, as no export is; nothing counted', async () => {
    const narrow = await makeAdmin('exp_narrow', ['users.read', 'audit.export']);
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUserRoles)
        .set({ scopeKind: 'country', scopeValue: 'NG' })
        .where(eq(adminUserRoles.adminId, narrow.adminId)),
    );
    const id = await makeExport(narrow.adminId, ready(crypto.randomUUID()));
    const res = await send(
      `/exports/${id}/download-link`,
      await sessionOf(narrow),
      crypto.randomUUID(),
    );
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ reason: 'not_found' });
    expect((await counted(id)).count).toBe(0);
  });

  test('refusals: step-up, a lost permission, another admin, not ready, expired; none counted', async () => {
    const stale = await sessionOf(owner, false);
    const id = await makeExport(owner.adminId);
    await withAdminTx(database, (tx) =>
      tx.update(adminExports).set(ready(id)).where(eq(adminExports.id, id)),
    );
    const refused = await send(`/exports/${id}/download-link`, stale, crypto.randomUUID());
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({
      reason: 'reauth_required',
      permission: 'audit.export',
    });
    expect((await counted(id)).count).toBe(0);
    expect(
      (await send(`/exports/${id}/download-link`, ownerCookie, crypto.randomUUID())).status,
    ).toBe(200);

    // The export's maker no longer holds the permission it was made under.
    const former = await makeAdmin('exp_former', []);
    const kept = await makeExport(former.adminId, ready(crypto.randomUUID()));
    const lost = await send(
      `/exports/${kept}/download-link`,
      await sessionOf(former),
      crypto.randomUUID(),
    );
    expect(lost.status).toBe(403);
    expect(await json(lost)).toMatchObject({ reason: 'permission', permission: 'audit.export' });

    const theirs = await makeExport(other.adminId, ready(crypto.randomUUID()));
    const foreign = await send(
      `/exports/${theirs}/download-link`,
      ownerCookie,
      crypto.randomUUID(),
    );
    expect(foreign.status).toBe(404);

    const queued = await makeExport(owner.adminId);
    const notReady = await send(
      `/exports/${queued}/download-link`,
      ownerCookie,
      crypto.randomUUID(),
    );
    expect(notReady.status).toBe(409);
    expect(await json(notReady)).toMatchObject({ reason: 'illegal_state' });

    const gone = await makeExport(owner.adminId, { status: 'expired' });
    const expired = await send(`/exports/${gone}/download-link`, ownerCookie, crypto.randomUUID());
    expect(expired.status).toBe(410);
    expect(await json(expired)).toMatchObject({ reason: 'expired' });

    const late = await makeExport(owner.adminId, ready(crypto.randomUUID(), -1));
    expect(
      (await send(`/exports/${late}/download-link`, ownerCookie, crypto.randomUUID())).status,
    ).toBe(410);

    for (const unchanged of [kept, theirs, queued, gone, late]) {
      expect((await counted(unchanged)).count).toBe(0);
    }
  });
});

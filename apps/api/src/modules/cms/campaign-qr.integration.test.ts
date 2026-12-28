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
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { adminCmsPageQrRoute } from '@1minitman/contracts/routes';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { matrixOfSvg } from './campaign-qr.test-support';
import { campaignQrMatrix } from './domain/campaign-qr';
import { postgresCmsStore } from './index';

// The campaign QR export `GET /admin/v1/cms/pages/{id}/qr` [WEB W40] (P-1177, TRX-951;
// GAP-MOD15-07, settled by TRX-026) on a real database, through HTTP: `content.manage` only; 404
// for an unknown page, 409 for a page with no campaign, any status served; the SVG encodes
// `{PUBLIC_SITE_URL}/get?src=qr&campaign={code}`, an attachment never cached; a URL over 100
// characters is 422; no site URL is 503. A read: no audit row.

const url = process.env.ADMIN_DATABASE_URL;
type Json = Record<string, unknown>;
interface Who {
  adminId: string;
  cookie: string;
}

const SITE = 'https://1minitman.com';
/** A site URL long enough that the QR URL passes 100 characters. */
const LONG_SITE = `https://${'s'.repeat(60)}.example`;

describe.skipIf(!url)('P-1177: the campaign QR export', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let longApp: ReturnType<typeof createApp>;
  let bareApp: ReturnType<typeof createApp>;
  let editor: Who;
  let reviewer: Who;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const pages: string[] = [];
  const reason = 'campaign poster for print';

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_qr_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'Campaign QR test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `qr.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Editor',
          displayName: `Qr ${label}`,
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
    admins.push(adminId);
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  const appWith = (siteUrl?: string) => {
    const base = testAppDeps();
    return createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        cms: { store: postgresCmsStore(database) },
        ...(siteUrl ? { publicSiteUrl: siteUrl } : {}),
      },
    });
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    editor = await makeAdmin('editor', ['content.manage']);
    reviewer = await makeAdmin('reviewer', ['content.review']);
    app = appWith(SITE);
    longApp = appWith(LONG_SITE);
    bareApp = appWith();
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const pageIds = sql`${`{${pages.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM site_page_sections WHERE page_id = ANY(${pageIds})`);
          await tx.execute(sql`DELETE FROM site_pages WHERE id = ANY(${pageIds})`);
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
      url,
    );
    await database.close();
  });

  const call = (who: Who, method: string, path: string, body?: unknown, etag?: string, on = app) =>
    on.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(etag ? { 'if-match': `"${etag}"` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const auditCount = async (targetId: string) =>
    (
      await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM admin_audit_log WHERE target_id = ${targetId}`)
    )[0]!.n;

  const newPage = async (overrides: Json) => {
    const res = await call(editor, 'POST', '/cms/pages', {
      slug: `/go/qr-${run}-${pages.length}`,
      locale: 'en',
      title: 'Synthetic campaign',
      reason,
      ...overrides,
    });
    expect(res.status).toBe(201);
    const page = (await res.json()) as Json;
    pages.push(String(page.id));
    return page;
  };

  test('a draft campaign page: the SVG of {site}/get?src=qr&campaign={code}, an attachment never cached, not audited', async () => {
    const code = `qr-${run}`;
    const page = await newPage({ template: 'campaign', page_type: 'landing', campaign_code: code });
    expect(page.status).toBe('draft');
    const id = String(page.id);
    const before = await auditCount(id);

    const res = await call(editor, 'GET', `/cms/pages/${id}/qr`);
    expect(res.status).toBe(200);
    expect(adminCmsPageQrRoute.responses[200].content['image/svg+xml']).toBeDefined();
    expect(res.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="qr-${code}.svg"`);
    const svg = await res.text();
    const expected = `${SITE}/get?src=qr&campaign=${code}`;
    expect(matrixOfSvg(svg)).toEqual(campaignQrMatrix(expected));
    expect(svg).toContain(`>${expected.replaceAll('&', '&amp;')}</text>`);
    expect(await auditCount(id)).toBe(before);

    // Any status: an archived page still exports.
    const archived = await call(
      editor,
      'POST',
      `/cms/pages/${id}/archive`,
      { reason },
      String(page.etag),
    );
    expect(archived.status).toBe(200);
    expect((await call(editor, 'GET', `/cms/pages/${id}/qr`)).status).toBe(200);
  });

  test('content.manage only: a reviewer without it is 403', async () => {
    const page = await newPage({
      template: 'campaign',
      page_type: 'landing',
      campaign_code: `qr-${run}-r`,
    });
    await expectContract(
      adminCmsPageQrRoute,
      await call(reviewer, 'GET', `/cms/pages/${String(page.id)}/qr`),
      403,
      { surface: 'admin' },
    );
  });

  test('an unknown page is 404; a page with no campaign is 409', async () => {
    await expectContract(
      adminCmsPageQrRoute,
      await call(editor, 'GET', `/cms/pages/0190a000-0000-7000-8000-00000000f177/qr`),
      404,
      { surface: 'admin' },
    );
    const plain = await newPage({ template: 'generic' });
    const body = (await expectContract(
      adminCmsPageQrRoute,
      await call(editor, 'GET', `/cms/pages/${String(plain.id)}/qr`),
      409,
      { surface: 'admin' },
    )) as Json;
    expect(String(body.type)).toEndWith('illegal_state');
  });

  test('a URL over 100 characters is 422; no site URL configured is 503', async () => {
    const page = await newPage({
      template: 'campaign',
      page_type: 'landing',
      campaign_code: `qr-${run}-l`,
    });
    const id = String(page.id);
    expect(`${LONG_SITE}/get?src=qr&campaign=qr-${run}-l`.length).toBeGreaterThan(100);
    const body = (await expectContract(
      adminCmsPageQrRoute,
      await call(editor, 'GET', `/cms/pages/${id}/qr`, undefined, undefined, longApp),
      422,
      { surface: 'admin' },
    )) as { errors: Json[] };
    expect(body.errors).toEqual([
      expect.objectContaining({ path: 'campaign_code', code: 'too_long' }),
    ]);
    await expectContract(
      adminCmsPageQrRoute,
      await call(editor, 'GET', `/cms/pages/${id}/qr`, undefined, undefined, bareApp),
      503,
      { surface: 'admin' },
    );
    // Positive control: the same page on the production-length site URL exports.
    expect((await call(editor, 'GET', `/cms/pages/${id}/qr`)).status).toBe(200);
  });
});

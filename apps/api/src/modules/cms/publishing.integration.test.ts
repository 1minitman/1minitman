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
import {
  adminCmsPreviewLinkCreateRoute,
  adminCmsPublishRunListRoute,
  publicContentExportRoute,
  publicContentPreviewRoute,
} from '@1minitman/contracts/routes';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  DEPLOYER_NOT_CONFIGURED,
  postgresPublicContentStore,
  postgresPublishingStore,
} from './index';
import { lockingSiteQueue, SITE_QUEUE_WAIT_MS } from '@1minitman/db/test-support';

// MOD-15-API-07 (P-0856; TRX-630; TRX-021, TRX-023; GAP-MOD15-02, GAP-MOD15-07, GAP-MOD15-12) on a
// real database through HTTP: the build's export behind its token, served by the member API login
// through 0253's definer (live snapshots only); a preview link made by an admin (audited) and
// opened on the public API (draft content, `no-store`, `noindex`, one 404 for every failure); the
// publish runs list with its cursor and P-0853's carried deployer line. The definers' own rules
// (public keys, investors, withdrawn stories) are change-set-0253's.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const BUILD_TOKEN = 'b'.repeat(64);
const PREVIEW_SECRET = 'p'.repeat(64);
const PREVIEW_ORIGIN = 'https://preview.example.test';
type Json = Record<string, unknown>;
interface Who {
  adminId: string;
  cookie: string;
}

describe.skipIf(!adminUrl || !memberUrl || !ownerUrl)(
  'MOD-15-API-07: export, preview links, publish runs',
  () => {
    let adminDb: Database;
    let memberDb: Database;
    let owner: postgres.Sql;
    let access: AdminAccess;
    let app: ReturnType<typeof createApp>;
    let deployerOn = false;
    let unset: ReturnType<typeof createApp>;
    let noOrigin: ReturnType<typeof createApp>;
    let editor: Who;
    let outsider: Who;
    const run = crypto.randomUUID().slice(0, 8);
    const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
    const admins: string[] = [];
    const roleIds: string[] = [];
    const pages: string[] = [];
    const stories: string[] = [];
    const runs: string[] = [];
    const reason = 'checking the draft before review';

    const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
      const adminId = await withAdminTx(adminDb, async (tx) => {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `t_cmsp_${label}_${letters}`,
            name: `Test ${label}`,
            description: 'P-0856 test role',
          })
          .returning({ id: adminRoles.id });
        roleIds.push(role!.id);
        if (permissions.length > 0) {
          await tx
            .insert(adminRolePermissions)
            .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
        }
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: `cmsp.${label}.${run}@1minit.com`,
            fullName: 'Synthetic Editor',
            displayName: `Cmsp ${label}`,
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
      const [factor] = await adminDb.db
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
        cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(
          ';',
        )[0]!,
      };
    };

    /** A page as the migration role; `publish` takes it through review to published. */
    const page = async (slug: string, title: string, publish: boolean) => {
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO site_pages (slug, locale, template, title)
      VALUES (${`/p0856-${slug}-${run}`}, 'en', 'about', ${title}) RETURNING id::text AS id`;
      pages.push(row!.id);
      if (publish) {
        await owner`UPDATE site_pages SET status = 'in_review', updated_by = ${editor.adminId} WHERE id = ${row!.id}`;
        await owner`UPDATE site_pages SET status = 'approved', approved_by = ${outsider.adminId} WHERE id = ${row!.id}`;
        await owner`UPDATE site_pages SET status = 'published', published_by = ${outsider.adminId} WHERE id = ${row!.id}`;
      }
      return row!.id;
    };

    beforeAll(async () => {
      adminDb = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
      memberDb = createDatabase({
        url: memberUrl ?? '',
        surface: 'member',
        appEnv: 'local',
        max: 2,
      });
      owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
      access = createAdminAccess({ appEnv: 'local', database: adminDb });
      editor = await makeAdmin('editor', ['content.manage']);
      outsider = await makeAdmin('outsider', []);
      const base = testAppDeps();
      const surfaces = {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
      };
      app = createApp({
        ...base,
        surfaces: {
          ...surfaces,
          cms: {
            publishing: postgresPublishingStore(adminDb),
            previewSecret: PREVIEW_SECRET,
            previewOrigin: PREVIEW_ORIGIN,
            // P-1426: what the worker's heartbeat says, read at each request.
            deployerConfigured: () => Promise.resolve(deployerOn),
          },
          publicContent: {
            buildToken: BUILD_TOKEN,
            previewSecret: PREVIEW_SECRET,
            store: postgresPublicContentStore(memberDb),
          },
        },
      });
      // P-1442: a secret but no CMS_PREVIEW_ORIGIN, as before the preview project exists.
      noOrigin = createApp({
        ...base,
        surfaces: {
          ...surfaces,
          cms: { publishing: postgresPublishingStore(adminDb), previewSecret: PREVIEW_SECRET },
        },
      });
      // No token, no secret: what a deployment before MOD-15-OPS-01 answers.
      unset = createApp({
        ...base,
        surfaces: {
          ...surfaces,
          cms: { publishing: postgresPublishingStore(adminDb) },
          publicContent: { store: postgresPublicContentStore(memberDb) },
        },
      });
    });

    afterAll(async () => {
      await owner`DELETE FROM cms_publish_runs WHERE id = ANY(${runs}::uuid[])`;
      await owner`DELETE FROM stories WHERE id = ANY(${stories}::uuid[])`;
      await owner.begin(async (tx) => {
        // Publish snapshots are immutable (a trigger); with triggers off the owner removes them.
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM content_revisions WHERE entity_id = ANY(${pages}::text[])`;
        await tx`DELETE FROM site_pages WHERE id = ANY(${pages}::uuid[])`;
      });
      await withAdminTx(adminDb, async (tx) => {
        await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
        await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
        await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
        await tx
          .update(adminSessions)
          .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
          .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
      });
      await Promise.all([adminDb.close(), memberDb.close(), owner.end()]);
    });

    const adminCall = (who: Who, method: string, path: string, body?: unknown, on = app) =>
      on.request(`/admin/v1${path}`, {
        method,
        headers: {
          cookie: who.cookie,
          'cf-connecting-ip': '203.0.113.9',
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const exportCall = (query: string, authorization?: string, on = app) =>
      on.request(`/public/v1/content/export${query}`, {
        headers: authorization === undefined ? {} : { authorization },
      });
    const json = async (res: Response) => (await res.json()) as Json;
    const itemsOf = (body: Json) =>
      body.items as { entity_type: string; entity_id: string; data: Json }[];

    test('TRX-630: the export is live snapshots only, behind the build token, no-store with an ETag', async () => {
      const live = await page('live', 'Published words', true);
      const draft = await page('draft', 'Not yet', false);
      await owner`UPDATE site_pages SET status = 'draft', title = 'Edited words' WHERE id = ${live}`;

      const res = await exportCall('?locale=en', `Bearer ${BUILD_TOKEN}`);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('etag')).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
      const body = (await expectContract(publicContentExportRoute, res, 200)) as Json;
      expect(body.locale).toBe('en');
      const pagesOut = new Map(
        itemsOf(body)
          .filter((i) => i.entity_type === 'site_pages')
          .map((i) => [i.entity_id, i.data]),
      );
      expect(pagesOut.get(live)?.title).toBe('Published words');
      expect(pagesOut.has(draft)).toBe(false);
      expect(itemsOf(body).some((i) => i.entity_type === 'site_settings')).toBe(true);
      expect(itemsOf(body).some((i) => i.entity_type === 'countries')).toBe(true);

      // The same content gives the same ETag.
      const again = await exportCall('?locale=en', `Bearer ${BUILD_TOKEN}`);
      expect(again.headers.get('etag')).toBe(res.headers.get('etag'));
    });

    test('the export refuses without the build token (401, one answer), an unknown locale (422), and answers 503 with no token set', async () => {
      for (const authorization of [
        undefined,
        `Bearer ${'c'.repeat(64)}`,
        BUILD_TOKEN,
        `Basic ${BUILD_TOKEN}`,
      ]) {
        const res = await exportCall('?locale=en', authorization);
        expect({ authorization, status: res.status }).toEqual({ authorization, status: 401 });
        expect((await json(res)).detail).toBe('The request does not carry the build token');
      }
      expect((await exportCall('?locale=de', `Bearer ${BUILD_TOKEN}`)).status).toBe(422);
      expect((await exportCall('?locale=en', `Bearer ${BUILD_TOKEN}`, unset)).status).toBe(503);
    });

    test('GAP-MOD15-02: a preview link shows the draft (no-store, noindex) and is audited; a changed or unknown token is one 404', async () => {
      const pageId = await page('preview', 'Draft headline', false);
      const created = await adminCall(editor, 'POST', '/cms/preview-links', {
        reason,
        entity_type: 'site_pages',
        id: pageId,
        locale: 'en',
      });
      const link = (await expectContract(adminCmsPreviewLinkCreateRoute, created, 201)) as Json;
      const days = (Date.parse(link.expires_at as string) - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThanOrEqual(7);
      expect(link.path).toBe(`/public/v1/preview/${link.token as string}`);

      const opened = await app.request(link.path as string);
      expect(opened.headers.get('cache-control')).toBe('no-store');
      expect(opened.headers.get('x-robots-tag')).toBe('noindex');
      const preview = (await expectContract(publicContentPreviewRoute, opened, 200)) as Json;
      expect(preview).toMatchObject({
        entity_type: 'site_pages',
        id: pageId,
        locale: 'en',
        status: 'draft',
        data: { title: 'Draft headline', sections: [], blocks: [] },
      });

      // The draft as it is when opened: an edit shows at once.
      await owner`UPDATE site_pages SET title = 'Second draft' WHERE id = ${pageId}`;
      expect(((await json(await app.request(link.path as string))).data as Json).title).toBe(
        'Second draft',
      );

      const [audit] = (await adminDb.db.execute(sql`
      SELECT action, target_type, reason, permission_key FROM admin_audit_log
       WHERE target_id = ${pageId} AND action = 'cms.preview_link.create'
    `)) as unknown as Json[];
      expect(audit).toMatchObject({
        target_type: 'site_pages',
        reason,
        permission_key: 'content.manage',
      });

      const token = link.token as string;
      const [payload, signature] = token.split('.') as [string, string];
      for (const bad of [
        `${payload}.${'0'.repeat(64)}`,
        `${payload.slice(0, -2)}AA.${signature}`,
        'not-a-token',
      ]) {
        const res = await app.request(`/public/v1/preview/${bad}`);
        expect({ bad, status: res.status }).toEqual({ bad, status: 404 });
      }
      // Archived after the link was made: gone too.
      await owner`UPDATE site_pages SET status = 'archived', archived_at = now() WHERE id = ${pageId}`;
      expect((await app.request(link.path as string)).status).toBe(404);
      // Without the secret the public route answers 503.
      expect((await unset.request(link.path as string)).status).toBe(503);
    });

    test('a preview link needs content.manage, an item of the export types in that locale, and the secret', async () => {
      const pageId = await page('rules', 'Rules', false);
      const body = { reason, entity_type: 'site_pages', id: pageId, locale: 'en' };
      expect((await adminCall(outsider, 'POST', '/cms/preview-links', body)).status).toBe(403);
      expect(
        (await adminCall(editor, 'POST', '/cms/preview-links', { ...body, locale: 'fr' })).status,
      ).toBe(404);
      expect(
        (
          await adminCall(editor, 'POST', '/cms/preview-links', {
            ...body,
            id: crypto.randomUUID(),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await adminCall(editor, 'POST', '/cms/preview-links', {
            ...body,
            entity_type: 'investor_documents',
          })
        ).status,
      ).toBe(422);
      expect((await adminCall(editor, 'POST', '/cms/preview-links', body, unset)).status).toBe(503);
    });

    test('P-1442 (TRX-1217): a link carries the preview project url while CMS_PREVIEW_ORIGIN is set, and none while it is not', async () => {
      const pageId = await page('preview-url', 'Draft for the preview project', false);
      const body = { reason, entity_type: 'site_pages', id: pageId, locale: 'en' };
      const link = (await expectContract(
        adminCmsPreviewLinkCreateRoute,
        await adminCall(editor, 'POST', '/cms/preview-links', body),
        201,
      )) as Json;
      expect(link.url).toBe(`${PREVIEW_ORIGIN}/preview/${link.token as string}`);
      expect(link.path).toBe(`/public/v1/preview/${link.token as string}`);

      const bare = (await expectContract(
        adminCmsPreviewLinkCreateRoute,
        await adminCall(editor, 'POST', '/cms/preview-links', body, noOrigin),
        201,
      )) as Json;
      expect('url' in bare).toBe(false);
      expect(bare.path).toBe(`/public/v1/preview/${bare.token as string}`);
    });

    test('a preview link is 404 for an archived item or a story whose consent was withdrawn (review of #852)', async () => {
      const archived = await page('archived-link', 'Gone', false);
      await owner`UPDATE site_pages SET status = 'archived', archived_at = now() WHERE id = ${archived}`;
      const story = async (withdrawn: boolean) => {
        const [row] = await owner<{ id: string }[]>`
          INSERT INTO stories (slug, locale, title, body_md, consent_status, withdrawn_at)
          VALUES (${`p0856-story-${withdrawn ? 'w' : 'a'}-${run}`}, 'en', 'Synthetic story', 'Body',
                  ${withdrawn ? 'withdrawn' : 'active'},
                  ${withdrawn ? new Date().toISOString() : null}::timestamptz)
          RETURNING id::text AS id`;
        stories.push(row!.id);
        return row!.id;
      };
      const link = (entity_type: string, id: string) =>
        adminCall(editor, 'POST', '/cms/preview-links', { reason, entity_type, id, locale: 'en' });
      expect((await link('site_pages', archived)).status).toBe(404);
      expect((await link('stories', await story(true))).status).toBe(404);
      expect((await link('stories', await story(false))).status).toBe(201);
    });

    test(
      'GAP-MOD15-07: publish runs, newest queued first, by cursor and status, with the deployer line',
      lockingSiteQueue('shared', async () => {
        // 26 runs queued in the future, so they lead the list: one page of 25 and the next.
        const base = new Date(Date.now() + 365 * 86_400_000).toISOString();
        const made = await owner<{ id: string; n: number }[]>`
        INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger, queued_at,
                                      started_at, finished_at)
        SELECT 'site_pages', ${`p0856-${run}-`} || n, 1,
               CASE WHEN n % 2 = 0 THEN 'queued' ELSE 'succeeded' END, 'publish',
               ${base}::timestamptz + n * interval '1 second',
               ${base}::timestamptz + n * interval '1 second',
               CASE WHEN n % 2 = 0 THEN NULL ELSE ${base}::timestamptz + n * interval '1 second' END
          FROM generate_series(0, 25) AS n
        RETURNING id::text AS id, (regexp_replace(entity_id, '^.*-', ''))::int AS n`;
        // Newest first: n = 25 down to 0.
        const byN = [...made].sort((a, b) => b.n - a.n);
        runs.push(...byN.map((r) => r.id));

        const first = await adminCall(editor, 'GET', '/cms/publish-runs?limit=25');
        const page1 = (await expectContract(adminCmsPublishRunListRoute, first, 200)) as Json;
        expect(page1.deployer).toEqual({ configured: false, notice: DEPLOYER_NOT_CONFIGURED });
        // P-1426 (TRX-1201): once the worker's heartbeat says its deployer is the real one, the
        // list says so on the next request, with no notice.
        deployerOn = true;
        try {
          const configured = await json(
            await adminCall(editor, 'GET', '/cms/publish-runs?limit=25'),
          );
          expect(configured.deployer).toEqual({ configured: true, notice: null });
        } finally {
          deployerOn = false;
        }
        expect((page1.items as Json[]).map((r) => r.id)).toEqual(byN.slice(0, 25).map((r) => r.id));
        expect(page1.has_more).toBe(true);
        const second = await json(
          await adminCall(
            editor,
            'GET',
            `/cms/publish-runs?limit=25&cursor=${page1.next_cursor as string}`,
          ),
        );
        expect((second.items as Json[])[0]?.id).toBe(byN[25]!.id);

        const queuedOnly = await json(
          await adminCall(editor, 'GET', '/cms/publish-runs?status=queued&limit=25'),
        );
        expect((queuedOnly.items as Json[]).slice(0, 13).map((r) => r.id)).toEqual(
          byN.filter((r) => r.n % 2 === 0).map((r) => r.id),
        );
        expect((queuedOnly.items as Json[])[0]).toMatchObject({
          status: 'queued',
          finished_at: null,
          trigger: 'publish',
        });

        expect(
          (await adminCall(editor, 'GET', '/cms/publish-runs?cursor=bm90LWEtY3Vyc29y')).status,
        ).toBe(422);
        expect((await adminCall(outsider, 'GET', '/cms/publish-runs')).status).toBe(403);
      }),
      SITE_QUEUE_WAIT_MS,
    );
  },
);

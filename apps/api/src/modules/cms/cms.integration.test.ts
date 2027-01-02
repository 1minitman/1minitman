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
  withRemoteConfigForTest,
  withSharedTablesLock,
  lockingSiteQueue,
  SITE_QUEUE_WAIT_MS,
} from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { validatePublish } from './domain/validator';
import { publishFacts } from './infrastructure/cms-store';
import { postgresCmsStore } from './index';
import {
  adminCmsBlockRoutes,
  adminCmsPageRoutes,
  adminCmsSectionsGetRoute,
} from '@1minitman/contracts/routes';
import { expectContract } from '../../surfaces/contract-response.test-support';

// MOD-15-API-02 (P-0571, TRX-356): the A28 pages, sections and blocks API on a real database, as
// the admin API, through HTTP. Plan §4.3 rules 1–5: the website's live snapshot never takes a
// newer draft (1); the workflow's transitions, the two-person rule and the schedule (2); a pcm or
// fr row publishes only after a native review (3); block content is checked against its schema
// (4); a page has at most two ink bands and exactly one h1 source (5). Each write writes its one
// `cms.*` audit row; a refusal writes none.

const url = process.env.ADMIN_DATABASE_URL;
type Json = Record<string, unknown>;
interface Who {
  adminId: string;
  cookie: string;
}

describe.skipIf(!url)('MOD-15-API-02: A28 pages, sections and blocks', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let editor: Who;
  let reviewer: Who;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const pages: string[] = [];
  const blocks: string[] = [];
  const PERMISSIONS = ['content.manage', 'content.review', 'content.publish'];
  const reason = 'checked against the content rules';

  const makeAdmin = async (label: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_cms_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A28 test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(PERMISSIONS.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `cms.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Editor',
          displayName: `Cms ${label}`,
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

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    editor = await makeAdmin('editor');
    reviewer = await makeAdmin('reviewer');
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        cms: { store: postgresCmsStore(database) },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const pageIds = sql`${`{${pages.join(',')}}`}::uuid[]`;
          const blockIds = sql`${`{${blocks.join(',')}}`}::uuid[]`;
          await tx.execute(
            sql`DELETE FROM cms_publish_runs WHERE entity_id = ANY(${pageIds}::text[])`,
          );
          await tx.execute(sql`DELETE FROM site_page_sections WHERE page_id = ANY(${pageIds})`);
          await tx.execute(sql`DELETE FROM site_pages WHERE id = ANY(${pageIds})`);
          await tx.execute(sql`DELETE FROM site_blocks WHERE id = ANY(${blockIds})`);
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

  const call = (who: Who, method: string, path: string, body?: unknown, etag?: string) =>
    app.request(`/admin/v1${path}`, {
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
  const json = async (res: Response) => (await res.json()) as Json;
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);

  const header = { kind: 'page_header', content: { title: 'Synthetic page' } };
  const text = (body: string) => ({ kind: 'rich_text', content: { body, width: 'narrow' } });

  /** A new page, its id and ETag. */
  const newPage = async (overrides: Json = {}) => {
    const res = await call(editor, 'POST', '/cms/pages', {
      slug: `/cms-${run}-${pages.length}`,
      locale: 'en',
      template: 'generic',
      title: 'Synthetic page',
      reason,
      ...overrides,
    });
    expect(res.status).toBe(201);
    const page = await json(res);
    pages.push(String(page.id));
    return page;
  };
  const putSections = (who: Who, page: Json, sections: Json[]) =>
    call(
      who,
      'PUT',
      `/cms/pages/${String(page.id)}/sections`,
      { sections, reason },
      String(page.etag),
    );
  const step = (who: Who, row: Json, name: string, path = 'pages', body: Json = {}) =>
    call(
      who,
      'POST',
      `/cms/${path}/${String(row.id)}/${name}`,
      { reason, ...body },
      String(row.etag),
    );
  /** Sections, review, approval and publish of a fresh page; the published page. */
  const publishedPage = async (overrides: Json = {}) => {
    let page = await newPage(overrides);
    page = (await json(await putSections(editor, page, [{ inline_content: header }]))).page as Json;
    page = await json(await step(editor, page, 'submit'));
    page = await json(await step(reviewer, page, 'approve'));
    const res = await step(reviewer, page, 'publish');
    expect(res.status).toBe(200);
    return json(res);
  };

  test(
    'rules 1 and 2: draft → review → approved → published; a later edit is a new draft and the snapshot keeps serving',
    lockingSiteQueue('shared', async () => {
      const published = await publishedPage();
      expect(published).toMatchObject({ status: 'published', version: 2 });
      const live = String(published.live_revision_id);
      const [snapshot] = await database.db.execute<{ data: Json }>(sql`
      SELECT data FROM content_revisions WHERE id = ${live}::uuid`);
      expect(snapshot!.data).toMatchObject({
        title: 'Synthetic page',
        sections: [{ position: 0 }],
      });

      const edited = await json(
        await call(
          editor,
          'PATCH',
          `/cms/pages/${String(published.id)}`,
          { title: 'Newer draft', reason },
          String(published.etag),
        ),
      );
      expect(edited).toMatchObject({
        status: 'draft',
        version: 3,
        title: 'Newer draft',
        live_revision_id: live,
      });
      const [still] = await database.db.execute<{ data: Json }>(sql`
      SELECT data FROM content_revisions WHERE id = ${live}::uuid`);
      expect(still!.data.title).toBe('Synthetic page');
      expect(await auditOf(String(published.id))).toEqual([
        'cms.page.create',
        'cms.page.update',
        'cms.page.submit',
        'cms.page.approve',
        'cms.page.publish',
        'cms.page.update',
      ]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('rule 2: the approver is not the last editor; a step the workflow refuses is 409; early or stale is refused', async () => {
    let page = await newPage();
    page = (await json(await putSections(editor, page, [{ inline_content: header }]))).page as Json;
    page = await json(await step(editor, page, 'submit'));
    const self = await step(editor, page, 'approve');
    expect(self.status).toBe(403);
    expect((await json(self)).type).toContain('permission');
    expect((await step(reviewer, page, 'publish')).status).toBe(409);
    expect((await step(reviewer, { ...page, etag: '1-draft' }, 'approve')).status).toBe(412);
    page = await json(await step(reviewer, page, 'approve'));
    const past = await step(reviewer, page, 'schedule', 'pages', {
      publish_at: '2000-01-01T00:00:00Z',
    });
    expect(past.status).toBe(409);
    const later = await step(reviewer, page, 'schedule', 'pages', {
      publish_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(later.status).toBe(200);
    const scheduled = await json(later);
    const early = await step(reviewer, scheduled, 'publish');
    expect(early.status).toBe(409);
    expect(await auditOf(String(page.id))).toEqual([
      'cms.page.create',
      'cms.page.update',
      'cms.page.submit',
      'cms.page.approve',
      'cms.page.schedule',
    ]);
  });

  test(
    'P-0853 (TRX-627): a publish and an unpublish each queue a site.publish run in their own transaction; a refused step, an approval and a schedule queue none',
    lockingSiteQueue('shared', async () => {
      const runsOf = async (id: string) =>
        (
          await database.db.execute<{
            status: string;
            trigger: string;
            version: number;
            by: string;
          }>(
            sql`SELECT status, trigger, version, started_by::text AS by FROM cms_publish_runs
               WHERE entity_type = 'site_pages' AND entity_id = ${id} ORDER BY queued_at, id`,
          )
        ).map((row) => ({ ...row }));
      const published = await publishedPage();
      const id = String(published.id);
      expect(await runsOf(id)).toEqual([
        { status: 'queued', trigger: 'publish', version: 2, by: reviewer.adminId },
      ]);
      const off = await step(reviewer, published, 'unpublish');
      expect(off.status).toBe(200);
      expect((await runsOf(id)).map((r) => [r.trigger, r.version])).toEqual([
        ['publish', 2],
        ['unpublish', 2],
      ]);
      // Approved, scheduled, then published too early (409): nothing is queued.
      let page = await newPage();
      page = (await json(await putSections(editor, page, [{ inline_content: header }])))
        .page as Json;
      page = await json(await step(editor, page, 'submit'));
      page = await json(await step(reviewer, page, 'approve'));
      const scheduled = await json(
        await step(reviewer, page, 'schedule', 'pages', {
          publish_at: new Date(Date.now() + 86_400_000).toISOString(),
        }),
      );
      expect((await step(reviewer, scheduled, 'publish')).status).toBe(409);
      expect(await runsOf(String(page.id))).toEqual([]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'rule 3: a pcm page publishes only after a native review; an en row needs none',
    lockingSiteQueue('shared', async () => {
      let page = await newPage({ locale: 'pcm' });
      page = (await json(await putSections(editor, page, [{ inline_content: header }])))
        .page as Json;
      page = await json(await step(editor, page, 'submit'));
      page = await json(await step(reviewer, page, 'approve'));
      const refused = await step(reviewer, page, 'publish');
      expect(refused.status).toBe(422);
      const reviewed = await step(reviewer, page, 'native-review');
      expect(reviewed.status).toBe(200);
      page = await json(reviewed);
      expect(page.native_reviewed_by).toBe(reviewer.adminId);
      page = await json(await step(reviewer, page, 'publish'));
      expect(page.status).toBe('published');
      // An edit voids the review: the new text is published only after a new one.
      page = await json(
        await call(
          editor,
          'PATCH',
          `/cms/pages/${String(page.id)}`,
          { title: 'Changed', reason },
          String(page.etag),
        ),
      );
      expect(page).toMatchObject({
        status: 'draft',
        native_reviewed_by: null,
        native_reviewed_at: null,
      });
      page = await json(await step(editor, page, 'submit'));
      page = await json(await step(reviewer, page, 'approve'));
      expect((await step(reviewer, page, 'publish')).status).toBe(422);
      page = await json(await step(reviewer, page, 'native-review'));
      expect((await step(reviewer, page, 'publish')).status).toBe(200);
      const english = await newPage();
      expect((await step(reviewer, english, 'native-review')).status).toBe(422);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('rule 4: block content is checked against its schema; undefined and legacy kinds are refused', async () => {
    const create = (kind: string, content: Json) =>
      call(editor, 'POST', '/cms/blocks', {
        key: `cms_${run}_${kind}_${blocks.length}`,
        locale: 'en',
        kind,
        content,
        reason,
      });
    const ok = await create('cta_pair', {
      primary: { label: 'A', target: '/a' },
      secondary: { label: 'B', target: 'https://example.com/b' },
    });
    expect(ok.status).toBe(201);
    const block = await json(ok);
    blocks.push(String(block.id));
    const bad = await create('cta_pair', {
      primary: { label: 'A', target: '//evil.example' },
      secondary: { label: 'B', target: '/b' },
    });
    expect(bad.status).toBe(422);
    expect((await json(bad)).errors).toEqual([
      expect.objectContaining({ path: 'content.primary.target' }),
    ]);
    expect((await create('facts_box', {})).status).toBe(422);
    expect((await create('hero', {})).status).toBe(422);
    const badLink = await call(
      editor,
      'PATCH',
      `/cms/blocks/${String(block.id)}`,
      {
        content: {
          primary: { label: 'x'.repeat(2), target: 'javascript:alert(1)' },
          secondary: { label: 'B', target: '/b' },
        },
        reason,
      },
      String(block.etag),
    );
    expect(badLink.status).toBe(422);
    expect(await auditOf(String(block.id))).toEqual(['cms.block.create']);
  });

  test('rule 5: at most two ink bands and exactly one h1 source, at save and at publish', async () => {
    const page = await newPage();
    const tooMany = await putSections(editor, page, [
      { inline_content: header },
      { inline_content: text('a'), surface: 'ink_band' },
      { inline_content: text('b'), surface: 'ink_band' },
      { inline_content: text('c'), surface: 'ink_band' },
    ]);
    expect(tooMany.status).toBe(422);
    const none = await putSections(editor, page, [{ inline_content: text('a') }]);
    expect(none.status).toBe(422);
    const two = await putSections(editor, page, [
      { inline_content: header },
      {
        inline_content: {
          kind: 'hero_promise',
          content: {
            headline: 'Synthetic',
            subhead: 'Synthetic',
            cta: {},
            visual_mode: 'illustration',
          },
        },
      },
    ]);
    expect(two.status).toBe(422);
    const good = await putSections(editor, page, [
      { inline_content: header },
      { inline_content: text('a'), surface: 'ink_band' },
      { inline_content: text('b'), surface: 'ink_band' },
    ]);
    expect(good.status).toBe(200);
    // A section whose block has since changed kind cannot exist, but its content is checked again
    // at publish: an h1 source removed underneath the page (a section deleted by hand) refuses it.
    let saved = (await json(good)).page as Json;
    saved = await json(await step(editor, saved, 'submit'));
    saved = await json(await step(reviewer, saved, 'approve'));
    await database.db.execute(sql`
      DELETE FROM site_page_sections WHERE page_id = ${String(saved.id)}::uuid AND position = 0`);
    const publish = await step(reviewer, saved, 'publish');
    expect(publish.status).toBe(422);
  });

  test('blocks: a block in use is not deleted; a revision restores as a new draft', async () => {
    const created = await json(
      await call(editor, 'POST', '/cms/blocks', {
        key: `cms_${run}_header`,
        locale: 'en',
        kind: 'page_header',
        content: { title: 'First title' },
        reason,
      }),
    );
    blocks.push(String(created.id));
    const page = await newPage();
    expect((await putSections(editor, page, [{ block_id: created.id }])).status).toBe(200);
    const inUse = await call(
      editor,
      'DELETE',
      `/cms/blocks/${String(created.id)}`,
      { reason },
      String(created.etag),
    );
    expect(inUse.status).toBe(409);
    const edited = await json(
      await call(
        editor,
        'PATCH',
        `/cms/blocks/${String(created.id)}`,
        { content: { title: 'Second title' }, reason },
        String(created.etag),
      ),
    );
    const history = (
      await json(await call(editor, 'GET', `/cms/blocks/${String(created.id)}/revisions`))
    ).items as Json[];
    expect(history.map((r) => r.kind)).toEqual(['save', 'save']);
    const first = history[history.length - 1]!;
    const restored = await json(
      await call(
        editor,
        'POST',
        `/cms/blocks/${String(created.id)}/revisions/${String(first.id)}/restore`,
        { reason },
        String(edited.etag),
      ),
    );
    expect(restored).toMatchObject({
      status: 'draft',
      version: 3,
      content: { title: 'First title' },
    });
    expect(await auditOf(String(created.id))).toEqual([
      'cms.block.create',
      'cms.block.update',
      'cms.block.restore',
    ]);
  });

  test(
    'guards: a foreign revision, a restore from review, an editor approving, bad inline content, archive from published, a stale tag',
    lockingSiteQueue('shared', async () => {
      // Restore takes only the row's own revisions (404 otherwise), and a row in review comes back as a draft.
      const blockA = await json(
        await call(editor, 'POST', '/cms/blocks', {
          key: `cms_${run}_ga`,
          locale: 'en',
          kind: 'page_header',
          content: { title: 'A' },
          reason,
        }),
      );
      const blockB = await json(
        await call(editor, 'POST', '/cms/blocks', {
          key: `cms_${run}_gb`,
          locale: 'en',
          kind: 'page_header',
          content: { title: 'B' },
          reason,
        }),
      );
      blocks.push(String(blockA.id), String(blockB.id));
      const [revisionB] = (
        await json(await call(editor, 'GET', `/cms/blocks/${String(blockB.id)}/revisions`))
      ).items as Json[];
      const foreign = await call(
        editor,
        'POST',
        `/cms/blocks/${String(blockA.id)}/revisions/${String(revisionB!.id)}/restore`,
        { reason },
        String(blockA.etag),
      );
      expect(foreign.status).toBe(404);
      const inReview = await json(await step(editor, blockA, 'submit', 'blocks'));
      const [revisionA] = (
        await json(await call(editor, 'GET', `/cms/blocks/${String(blockA.id)}/revisions`))
      ).items as Json[];
      const restored = await call(
        editor,
        'POST',
        `/cms/blocks/${String(blockA.id)}/revisions/${String(revisionA!.id)}/restore`,
        { reason },
        String(inReview.etag),
      );
      expect(await json(restored)).toMatchObject({ status: 'draft' });

      // The approver cannot be the last editor, whoever that is.
      let page = await newPage();
      page = (await json(await putSections(editor, page, [{ inline_content: header }])))
        .page as Json;
      const before = String(page.etag);
      page = await json(
        await call(
          reviewer,
          'PATCH',
          `/cms/pages/${String(page.id)}`,
          { title: 'By the reviewer', reason },
          before,
        ),
      );
      // The tag after that edit: same version once submitted, other status, so stale.
      const preSubmit = String(page.etag);
      page = await json(await step(editor, page, 'submit'));
      expect((await step(reviewer, page, 'approve')).status).toBe(403);

      // A tag from before the submit is stale: the version is the same, the status is not.
      expect(
        (
          await call(
            editor,
            'PATCH',
            `/cms/pages/${String(page.id)}`,
            { title: 'Late', reason },
            preSubmit,
          )
        ).status,
      ).toBe(412);

      // Inline content is checked against its kind's schema.
      const fresh = await newPage();
      const badInline = await putSections(editor, fresh, [
        { inline_content: header },
        { inline_content: { kind: 'rich_text', content: { body: 'x', width: 'full' } } },
      ]);
      expect(badInline.status).toBe(422);

      // A published item is unpublished, not archived.
      const published = await publishedPage();
      expect((await step(reviewer, published, 'archive')).status).toBe(409);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // The reads and the page restore, each against its contract: the contract freeze needs every
  // built operation requested by a test with its full path (MOD-19 §4.1, #589; merge-up of #562).
  test('the reads and a page restore answer as their contracts declare', async () => {
    let page = await newPage();
    page = (await json(await putSections(editor, page, [{ inline_content: header }]))).page as Json;
    const id = String(page.id);
    const list = (await expectContract(
      adminCmsPageRoutes.list,
      await call(editor, 'GET', '/cms/pages'),
      200,
    )) as { items: Json[] };
    expect(list.items.some((row) => row.id === page.id)).toBe(true);
    // Page two through the cursor (#562: its key is an instant too). Page sizes are 25, 50 or 100,
    // so the store makes a one-row page's cursor and the route takes it at the default size.
    await newPage();
    const pageOne = await postgresCmsStore(database).list('site_pages', { limit: 1 });
    expect(pageOne.items).toHaveLength(1);
    expect(pageOne.nextCursor).toBeString();
    await expectContract(
      adminCmsPageRoutes.list,
      await call(editor, 'GET', `/cms/pages?cursor=${pageOne.nextCursor!}`),
      200,
    );
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    const one = (await expectContract(
      adminCmsPageRoutes.get,
      await call(editor, 'GET', `/cms/pages/${id}`),
      200,
    )) as Json;
    expect(String(one.updated_at)).toMatch(iso);
    expect(String(one.created_at)).toMatch(iso);
    await expectContract(
      adminCmsSectionsGetRoute,
      await call(editor, 'GET', `/cms/pages/${id}/sections`),
      200,
    );
    const history = (await expectContract(
      adminCmsPageRoutes.revisions,
      await call(editor, 'GET', `/cms/pages/${id}/revisions`),
      200,
    )) as { items: Json[] };
    const first = history.items.at(-1)!;
    expect(String(first.created_at)).toMatch(iso);
    const restored = (await expectContract(
      adminCmsPageRoutes.restore,
      await call(
        editor,
        'POST',
        `/cms/pages/${id}/revisions/${String(first.id)}/restore`,
        { reason },
        String(page.etag),
      ),
      200,
    )) as Json;
    expect(restored.id).toBe(page.id);

    const created = await call(editor, 'POST', '/cms/blocks', {
      key: `cms_${run}_reads_${blocks.length}`,
      locale: 'en',
      kind: 'rich_text',
      content: { body: 'Synthetic block', width: 'narrow' },
      reason,
    });
    expect(created.status).toBe(201);
    const block = await json(created);
    blocks.push(String(block.id));
    await expectContract(adminCmsBlockRoutes.list, await call(editor, 'GET', '/cms/blocks'), 200);
    await expectContract(
      adminCmsBlockRoutes.get,
      await call(editor, 'GET', `/cms/blocks/${String(block.id)}`),
      200,
    );
  });

  // #562 review: rows that share the boundary row's updated_at (one transaction's now(), or the
  // same millisecond) are each listed once across pages; a cursor keeps the microseconds.
  test('a cursor skips no row tied with the page boundary, and repeats none', async () => {
    const tied = [await newPage(), await newPage(), await newPage()].map((p) => String(p.id));
    const ids = sql`${`{${tied.join(',')}}`}::uuid[]`;
    // Far in the future, so these three are the newest rows: two equal, one in the same ms.
    await withAdminTx(database, (tx) =>
      tx.execute(sql`
        UPDATE site_pages SET updated_at = CASE id
            WHEN ${tied[2]}::uuid THEN '2999-01-01 00:00:00.123789+00'::timestamptz
            ELSE '2999-01-01 00:00:00.123456+00'::timestamptz END
         WHERE id = ANY(${ids})`),
    );
    const store = postgresCmsStore(database);
    const seen: string[] = [];
    let after: { updatedAt: string; id: string } | undefined;
    for (let page = 0; page < 3; page += 1) {
      const result = await store.list('site_pages', { limit: 1, ...(after ? { after } : {}) });
      seen.push(...result.items.map((row) => String(row.id)));
      const cursor = JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString('utf8')) as {
        v: [string, string];
      };
      after = { updatedAt: cursor.v[0], id: cursor.v[1] };
    }
    expect(seen.sort()).toEqual([...tied].sort());
    // A forged cursor is a validation problem, never a 500 from the timestamptz cast.
    const forged = Buffer.from(JSON.stringify({ l: 'site_pages', v: ['soon', tied[0]] })).toString(
      'base64url',
    );
    expect((await call(editor, 'GET', `/cms/pages?cursor=${forged}`)).status).toBe(422);
  });

  test('rule 9: a page with prices needs a content.review_legal approver; rule 13: a redirect chain is refused', async () => {
    let page = await newPage({ template: 'plans' });
    page = (await json(await putSections(editor, page, [{ inline_content: header }]))).page as Json;
    page = await json(await step(editor, page, 'submit'));
    page = await json(await step(reviewer, page, 'approve'));
    const refused = await step(reviewer, page, 'publish');
    expect(refused.status).toBe(422);
    expect((await json(refused)).errors).toEqual([
      // P-0631: a registry field code; the rule's own reason stays in the message.
      expect.objectContaining({
        code: 'not_allowed',
        message: expect.stringContaining('[legal_review]'),
      }),
    ]);
    expect(await auditOf(String(page.id))).not.toContain('cms.page.publish');

    // The second hop is tried in a savepoint, so the outer transaction can still clean up.
    const chained = await withAdminTx(database, async (tx) => {
      await tx.execute(sql`
        INSERT INTO redirects (from_path, to_target) VALUES (${`/cms-${run}-a`}, ${`/cms-${run}-b`})`);
      const code = await tx
        .transaction((savepoint) =>
          savepoint.execute(sql`
            INSERT INTO redirects (from_path, to_target) VALUES (${`/cms-${run}-b`}, ${`/cms-${run}-c`})`),
        )
        .then(
          () => 'inserted',
          (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code,
        );
      await tx.execute(sql`DELETE FROM redirects WHERE from_path LIKE ${`/cms-${run}-%`}`);
      return code;
    });
    expect(chained).toBe('23514');
  });

  test('rule 10: the offers switch is the feature flag; with it on, an offer page passes', async () => {
    class Rollback extends Error {}
    const seen: { enabled: boolean; rule10: string[] }[] = [];
    await withAdminTx(database, async (tx) => {
      const row = { id: crypto.randomUUID(), status: 'approved', template: 'offer', locale: 'en' };
      const check = async () => {
        const facts = await publishFacts(tx, 'site_pages', row);
        seen.push({
          enabled: facts.offersEnabled,
          rule10: validatePublish(facts)
            .filter((i) => i.rule === 10)
            .map((i) => i.reason),
        });
      };
      await tx.execute(sql`UPDATE feature_flags SET enabled = false WHERE key = 'offers.enabled'`);
      await check();
      await tx.execute(sql`UPDATE feature_flags SET enabled = true WHERE key = 'offers.enabled'`);
      await check();
      throw new Rollback();
    }).catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
    expect(seen).toEqual([
      { enabled: false, rule10: ['offers_disabled'] },
      { enabled: true, rule10: [] },
    ]);
  });

  test(
    'publishFacts: sections, media, approver, English fallback, prices and caps each come from the database',
    lockingSiteQueue('shared', async () => {
      const block = await json(
        await call(editor, 'POST', '/cms/blocks', {
          key: `cms_${run}_facts`,
          locale: 'en',
          kind: 'rich_text',
          content: { body: 'Facts', width: 'narrow' },
          reason,
        }),
      );
      blocks.push(String(block.id));
      const page = await newPage();
      expect(
        (await putSections(editor, page, [{ inline_content: header }, { block_id: block.id }]))
          .status,
      ).toBe(200);
      const en = await publishedPage();
      class Rollback extends Error {}
      let seen: Json = {};
      // The caps are set for this test only; everything else is written in a transaction rolled back.
      await withRemoteConfigForTest(
        {
          'discovery.daily_cap.basic': 31,
          'discovery.daily_cap.verified_free': 61,
          'intro.window_hours': 36,
        },
        () =>
          withAdminTx(database, async (tx) => {
            const [row] = (await tx.execute(
              sql`SELECT * FROM site_pages WHERE id = ${String(page.id)}::uuid`,
            )) as unknown as Json[];
            // A new page has no translation group; the English page joins one here.
            const [group] = (await tx.execute(sql`
            UPDATE site_pages SET translation_group_id = uuid_v7() WHERE id = ${String(en.id)}::uuid
            RETURNING translation_group_id::text AS id`)) as unknown as { id: string }[];
            const [medium] = (await tx.execute(sql`
            INSERT INTO media_library (storage_key, kind, mime_type, bytes, alt_text_key, licence,
                   licence_ref, consent_ref, is_real_member_or_model, expires_at, archived_at)
            VALUES (${`cms/${crypto.randomUUID()}/facts.png`}, 'image', 'image/png', 1, 'alt.facts', 'owned', 'LOG-1',
                   'consent-1', true, '2030-01-01T00:00:00Z', '2026-12-01T00:00:00Z')
            RETURNING id::text AS id`)) as unknown as { id: string }[];
            // The reviewer gains content.review_legal (global) inside this transaction only.
            const [role] = await tx
              .insert(adminRoles)
              .values({
                key: `t_cms_legal_${letters}`,
                name: 'Test legal',
                description: 'publishFacts test role',
              })
              .returning({ id: adminRoles.id });
            await tx
              .insert(adminRolePermissions)
              .values({ roleId: role!.id, permissionKey: 'content.review_legal' });
            await tx
              .insert(adminUserRoles)
              .values({ adminId: reviewer.adminId, roleId: role!.id, scopeKind: 'global' });
            // The editor holds the same role for one country only: rule 9 needs it globally.
            await tx.insert(adminUserRoles).values({
              adminId: editor.adminId,
              roleId: role!.id,
              scopeKind: 'country',
              scopeValue: 'GH',
            });
            // A group whose only English row is a draft (this page): the fallback is not published.
            const [draftGroup] = (await tx.execute(sql`
            UPDATE site_pages SET translation_group_id = uuid_v7() WHERE id = ${String(page.id)}::uuid
            RETURNING translation_group_id::text AS id`)) as unknown as { id: string }[];

            const facts = await publishFacts(tx, 'site_pages', {
              ...row!,
              og_image_id: medium!.id,
              approved_by: reviewer.adminId,
              fallback_to_en: true,
              translation_group_id: group!.id,
            });
            const other = await publishFacts(tx, 'site_pages', {
              ...row!,
              approved_by: editor.adminId,
              fallback_to_en: true,
              translation_group_id: draftGroup!.id,
            });
            const prices = (await tx.execute(
              sql`SELECT DISTINCT amount_usd_cents AS cents FROM v_public_plan_prices`,
            )) as unknown as { cents: number }[];
            seen = {
              sections: facts.sections,
              medium: facts.media.get(medium!.id),
              mediaIds: [...facts.media.keys()],
              approver: [facts.approver, other.approver],
              fallback: [facts.enFallbackPublished, other.enFallbackPublished],
              prices: facts.pricesUsdCents,
              expectedPrices: [0, ...prices.map((p) => Number(p.cents))],
              caps: facts.caps,
            };
            throw new Rollback();
          }).catch((error: unknown) => {
            if (!(error instanceof Rollback)) throw error;
          }),
      );
      expect(seen.sections).toEqual([
        {
          surface: expect.any(String),
          kind: 'page_header',
          content: header.content,
          blockLive: null,
        },
        {
          surface: expect.any(String),
          kind: 'rich_text',
          content: { body: 'Facts', width: 'narrow' },
          blockLive: false,
        },
      ]);
      expect(seen.medium).toEqual({
        id: (seen.mediaIds as string[])[0],
        kind: 'image',
        decorative: false,
        altTextKey: 'alt.facts',
        consentRef: 'consent-1',
        isRealMemberOrModel: true,
        expiresAt: new Date('2030-01-01T00:00:00Z'),
        archivedAt: new Date('2026-12-01T00:00:00Z'),
        // 0237 (P-0769): a row inserted without the API's complete check is still uploading.
        ready: false,
        // 0255 (P-0857): nor has cms.media.process seen it.
        processed: false,
        // P-1054 (M9): and it has no cleaned copy (renditions).
        sanitised: false,
        // P-0855: the licence (a story's own photo, Q3) and whether it stays off the public CDN (Q6).
        licence: 'owned',
        internalOnly: false,
        // P-1187 (0344): not a photo promoted from a story share.
        sourceStoryId: null,
      });
      expect(seen.approver).toEqual([
        { legal: true, safety: false },
        { legal: false, safety: false },
      ]);
      expect(seen.fallback).toEqual([true, false]);
      expect((seen.expectedPrices as number[]).length).toBeGreaterThan(1);
      expect(seen.prices).toEqual(seen.expectedPrices);
      expect(seen.caps).toEqual({ basic: 31, verifiedFree: 61, introHours: 36 });
    }),
    SITE_QUEUE_WAIT_MS,
  );
});

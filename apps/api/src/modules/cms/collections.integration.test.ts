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
import type { LinkCheckResult } from './domain/link-check';
import { postgresCmsCollectionsStore, postgresCmsStore, type LinkChecker } from './index';

// MOD-15-API-06a (P-0854, TRX-628): the A29 collections API on a real database, as the admin API,
// through HTTP. FAQs, press items and journal articles take the content workflow (rules 1–3);
// an FAQ about the offer waits for offers (rule 10); a coverage item publishes only after a link
// check that found its link working, recently enough (rule 16, Q1), and a new URL clears it; a
// press logo needs its permission; an article's body holds text and image kinds only (Q2); a
// medical or legal review needs a content.review_legal approver, who becomes its reviewer (Q3),
// and a safety article a content.review_safety one (rule 9); one published featured article per
// locale (Q6); a published slug that changes leaves a 301 (rule 13). Categories change their sort
// and active flag only (Q4); authors take `If-Match` on `updated_at` (Q5). Each write writes its
// one `cms.*` audit row. The link check's network is a fake here (its guard is link-check.test.ts).

const url = process.env.ADMIN_DATABASE_URL;
type Json = Record<string, unknown>;
interface Who {
  adminId: string;
  cookie: string;
}

describe.skipIf(!url)('MOD-15-API-06a: A29 FAQs, press and the journal', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let editor: Who;
  let reviewer: Who;
  let expert: Who;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const rows: { table: string; id: string }[] = [];
  const authors: string[] = [];
  const BASE = ['content.manage', 'content.review', 'content.publish'];
  const reason = 'checked against the content rules';

  /** What the fake link check answers next, and what it does while it "runs". */
  let linkAnswer: LinkCheckResult = { status: 200, outcome: 'ok' };
  let duringCheck: (() => Promise<void>) | null = null;
  const checked: string[] = [];
  const linkChecker: LinkChecker = {
    check: async (link) => {
      checked.push(link);
      if (duringCheck) await duringCheck();
      return linkAnswer;
    },
  };

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_cmsc_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A29 test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `cmsc.${label}.${run}@1minit.com`,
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
    editor = await makeAdmin('editor', BASE);
    reviewer = await makeAdmin('reviewer', BASE);
    expert = await makeAdmin('expert', [...BASE, 'content.review_legal', 'content.review_safety']);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        cms: {
          store: postgresCmsStore(database),
          collections: postgresCmsCollectionsStore(database),
          linkChecker,
        },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const of = (table: string) =>
            sql`${`{${rows
              .filter((r) => r.table === table)
              .map((r) => r.id)
              .join(',')}}`}::uuid[]`;
          // The publish runs its publishes queued (P-1469: they were left for good).
          await tx.execute(
            sql`DELETE FROM cms_publish_runs
                 WHERE entity_id = ANY(${`{${rows.map((r) => r.id).join(',')}}`}::text[])
                    OR started_by = ANY(${`{${admins.join(',')}}`}::uuid[])`,
          );
          await tx.execute(sql`DELETE FROM redirects WHERE from_path LIKE ${`%-${run}%`}`);
          await tx.execute(sql`DELETE FROM faqs WHERE id = ANY(${of('faqs')})`);
          await tx.execute(sql`DELETE FROM press_items WHERE id = ANY(${of('press_items')})`);
          await tx.execute(
            sql`DELETE FROM journal_articles WHERE id = ANY(${of('journal_articles')})`,
          );
          await tx.execute(
            sql`DELETE FROM journal_authors WHERE id = ANY(${`{${authors.join(',')}}`}::uuid[])`,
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
  const fieldErrors = async (res: Response) =>
    ((await json(res)).errors as { path: string; message: string }[]).map((e) => e.path);

  /** Creates a row through the API and keeps its id for clean-up. */
  const create = async (path: string, table: string, body: Json) => {
    const res = await call(editor, 'POST', path, { reason, ...body });
    expect(res.status).toBe(201);
    const row = await json(res);
    rows.push({ table, id: String(row.id) });
    expect(res.headers.get('etag')).toBe(`"${String(row.etag)}"`);
    return row;
  };
  const step = (who: Who, row: Json, name: string, path: string, body: Json = {}) =>
    call(
      who,
      'POST',
      `/cms/${path}/${String(row.id)}/${name}`,
      { reason, ...body },
      String(row.etag),
    );
  /** Submits (editor) and approves (`approver`) a row; the approved row. */
  const approved = async (row: Json, path: string, approver = reviewer) => {
    const submitted = await json(await step(editor, row, 'submit', path));
    const res = await step(approver, submitted, 'approve', path);
    expect(res.status).toBe(200);
    return json(res);
  };

  // FAQs ---------------------------------------------------------------------------------------

  test(
    'an FAQ: created, listed by topic, edited with If-Match, and published by another admin',
    lockingSiteQueue('shared', async () => {
      const faq = await create('/cms/faqs', 'faqs', {
        locale: 'en',
        question: `How does it work ${run}?`,
        answer_md: 'You meet people who share your **intentions**.',
        topics: ['home', 'how_it_works'],
        sort: 2,
      });
      expect(faq).toMatchObject({ status: 'draft', version: 1, topics: ['home', 'how_it_works'] });

      const listed = await json(
        await call(editor, 'GET', '/cms/faqs?topic=how_it_works&limit=100'),
      );
      expect((listed.items as Json[]).some((item) => item.id === faq.id)).toBe(true);
      const other = await json(await call(editor, 'GET', '/cms/faqs?topic=plans&limit=100'));
      expect((other.items as Json[]).some((item) => item.id === faq.id)).toBe(false);

      expect(
        (await call(editor, 'PATCH', `/cms/faqs/${String(faq.id)}`, { sort: 3, reason })).status,
      ).toBe(428);
      expect(
        (await call(editor, 'PATCH', `/cms/faqs/${String(faq.id)}`, { sort: 3, reason }, '9-draft'))
          .status,
      ).toBe(412);
      const edited = await json(
        await call(
          editor,
          'PATCH',
          `/cms/faqs/${String(faq.id)}`,
          { sort: 3, reason },
          String(faq.etag),
        ),
      );
      expect(edited).toMatchObject({ sort: 3, version: 2 });

      const ok = await approved(edited, 'faqs');
      const published = await json(await step(reviewer, ok, 'publish', 'faqs'));
      expect(published).toMatchObject({ status: 'published' });
      expect(published.live_revision_id).toBeString();
      expect(await auditOf(String(faq.id))).toEqual([
        'cms.faq.create',
        'cms.faq.update',
        'cms.faq.submit',
        'cms.faq.approve',
        'cms.faq.publish',
      ]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('rule 10: an FAQ about the offer does not publish while offers are off', async () => {
    const faq = await create('/cms/faqs', 'faqs', {
      locale: 'en',
      question: `Is there an offer ${run}?`,
      answer_md: 'Details soon.',
      topics: ['offer'],
    });
    const res = await step(reviewer, await approved(faq, 'faqs'), 'publish', 'faqs');
    expect(res.status).toBe(422);
    expect((await json(res)).errors).toEqual([
      expect.objectContaining({
        path: 'content',
        message: expect.stringContaining('offers_disabled'),
      }),
    ]);
  });

  test(
    'rule 3: a pcm FAQ needs its native review before it publishes',
    lockingSiteQueue('shared', async () => {
      const faq = await create('/cms/faqs', 'faqs', {
        locale: 'pcm',
        question: `Wetin be dis ${run}?`,
        answer_md: 'Na app.',
      });
      const ok = await approved(faq, 'faqs');
      expect((await step(reviewer, ok, 'publish', 'faqs')).status).toBe(422);
      const reviewed = await json(await step(reviewer, ok, 'native-review', 'faqs'));
      expect(reviewed.native_reviewed_by).toBe(reviewer.adminId);
      expect((await step(reviewer, reviewed, 'publish', 'faqs')).status).toBe(200);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // Press --------------------------------------------------------------------------------------

  const coverage = (extra: Json = {}) =>
    create('/cms/press', 'press_items', {
      kind: 'coverage',
      title: `Coverage ${run}`,
      outlet: 'Synthetic Daily',
      url: `https://news.example/story-${run}`,
      ...extra,
    });

  test(
    'rule 16: coverage publishes only after a working link check; a new URL clears it',
    lockingSiteQueue('shared', async () => {
      let item = await coverage();
      expect(item).toMatchObject({ link_status: null, link_checked_at: null });
      expect(item).not.toHaveProperty('locale');
      item = await approved(item, 'press');
      const unchecked = await step(reviewer, item, 'publish', 'press');
      expect(unchecked.status).toBe(422);
      expect(await fieldErrors(unchecked)).toEqual(['link_status']);

      // A failed check is stored as it answered; it still does not publish.
      linkAnswer = { status: 404, outcome: 'http_error' };
      const failed = await call(
        editor,
        'POST',
        `/cms/press/${String(item.id)}/link-check`,
        { reason },
        String(item.etag),
      );
      expect(failed.status).toBe(200);
      const failedBody = await json(failed);
      expect(failedBody.outcome).toBe('http_error');
      expect(failedBody.item).toMatchObject({ link_status: 404, status: 'approved' });
      expect((await step(reviewer, failedBody.item as Json, 'publish', 'press')).status).toBe(422);

      // A working check: the version and status are unchanged, so the same tag still publishes.
      linkAnswer = { status: 200, outcome: 'ok' };
      const good = await json(
        await call(
          editor,
          'POST',
          `/cms/press/${String(item.id)}/link-check`,
          { reason },
          String(item.etag),
        ),
      );
      const checkedItem = good.item as Json;
      expect(checkedItem).toMatchObject({
        link_status: 200,
        version: item.version,
        etag: item.etag,
      });
      expect(checkedItem.link_checked_at).toBeString();
      expect(checked).toContain(`https://news.example/story-${run}`);
      const published = await json(await step(reviewer, checkedItem, 'publish', 'press'));
      expect(published.status).toBe('published');

      // An edit of the URL is a new draft whose link has not been checked.
      const moved = await json(
        await call(
          editor,
          'PATCH',
          `/cms/press/${String(item.id)}`,
          { url: `https://news.example/moved-${run}`, reason },
          String(published.etag),
        ),
      );
      expect(moved).toMatchObject({ status: 'draft', link_status: null, link_checked_at: null });
      expect(await auditOf(String(item.id))).toEqual([
        'cms.press.create',
        'cms.press.submit',
        'cms.press.approve',
        'cms.press.link_check',
        'cms.press.link_check',
        'cms.press.publish',
        'cms.press.update',
      ]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('rule 16: a check older than cms.press.link_check_max_age_days does not publish', async () => {
    let item = await approved(await coverage(), 'press');
    item = (
      await json(
        await call(
          editor,
          'POST',
          `/cms/press/${String(item.id)}/link-check`,
          { reason },
          String(item.etag),
        ),
      )
    ).item as Json;
    await database.db.execute(sql`
      UPDATE press_items SET link_checked_at = now() - interval '8 days'
       WHERE id = ${String(item.id)}::uuid`);
    const stale = await step(reviewer, item, 'publish', 'press');
    expect(stale.status).toBe(422);
    expect(await fieldErrors(stale)).toEqual(['link_checked_at']);
  });

  test('the link check: stale tag 412, a release 409, a URL changed meanwhile 412, no native review', async () => {
    const item = await coverage();
    const path = `/cms/press/${String(item.id)}/link-check`;
    expect((await call(editor, 'POST', path, { reason })).status).toBe(428);
    expect((await call(editor, 'POST', path, { reason }, '9-draft')).status).toBe(412);
    const release = await create('/cms/press', 'press_items', {
      kind: 'release',
      title: `Release ${run}`,
      slug: `release-${run}`,
    });
    const notCoverage = await call(
      editor,
      'POST',
      `/cms/press/${String(release.id)}/link-check`,
      { reason },
      String(release.etag),
    );
    expect(notCoverage.status).toBe(409);

    // The URL changes while the check runs: its answer is not stored.
    duringCheck = async () => {
      await database.db.execute(sql`
        UPDATE press_items SET url = ${`https://news.example/elsewhere-${run}`}
         WHERE id = ${String(item.id)}::uuid`);
    };
    try {
      const raced = await call(editor, 'POST', path, { reason }, String(item.etag));
      expect(raced.status).toBe(412);
    } finally {
      duringCheck = null;
    }
    const [row] = await database.db.execute<{ link_status: number | null }>(sql`
      SELECT link_status FROM press_items WHERE id = ${String(item.id)}::uuid`);
    expect(row!.link_status).toBeNull();
    // Press has no locale: there is no native-review route.
    expect((await step(reviewer, item, 'native-review', 'press')).status).toBe(404);
  });

  test(
    'a press logo needs its permission; a published release slug change leaves a 301 (rule 13)',
    lockingSiteQueue('shared', async () => {
      const logo = await call(editor, 'POST', '/cms/press', {
        kind: 'coverage',
        title: `Logo ${run}`,
        logo_id: crypto.randomUUID(),
        reason,
      });
      expect(logo.status).toBe(422);
      expect(await fieldErrors(logo)).toEqual(['logo_permission']);

      let release = await create('/cms/press', 'press_items', {
        kind: 'release',
        title: `Release two ${run}`,
        slug: `launch-${run}`,
        summary: 'We launched.',
      });
      release = await approved(release, 'press');
      release = await json(await step(reviewer, release, 'publish', 'press'));
      const renamed = await call(
        editor,
        'PATCH',
        `/cms/press/${String(release.id)}`,
        { slug: `launch-day-${run}`, reason },
        String(release.etag),
      );
      expect(renamed.status).toBe(200);
      const [redirect] = await database.db.execute<{ to_target: string; code: number }>(sql`
      SELECT to_target, code FROM redirects WHERE from_path = ${`/press/launch-${run}`}`);
      expect(redirect).toEqual({ to_target: `/press/launch-day-${run}`, code: 301 });
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // Journal ------------------------------------------------------------------------------------

  const categoryId = async (slug: string) =>
    Number(
      (
        await database.db.execute<{ id: number }>(sql`
          SELECT id FROM journal_categories WHERE slug = ${slug}`)
      )[0]!.id,
    );
  const text = (body: string) => ({ kind: 'rich_text', content: { body, width: 'narrow' } });
  const article = async (extra: Json = {}) =>
    create('/cms/journal/articles', 'journal_articles', {
      slug: `article-${run}-${rows.length}`,
      locale: 'en',
      title: 'Dating with intention',
      excerpt: 'What we mean by it.',
      category_id: await categoryId('dating-with-intention'),
      body: [text('## Why\n\nBecause it matters.')],
      ...extra,
    });

  test("an article's body holds text and image kinds only (Q2); a missing category is 422", async () => {
    const embed = await call(editor, 'POST', '/cms/journal/articles', {
      slug: `embed-${run}`,
      locale: 'en',
      title: 'An embed',
      excerpt: 'No.',
      category_id: await categoryId('culture'),
      body: [{ kind: 'form_embed', content: { form_key: 'contact' } }],
      reason,
    });
    expect(embed.status).toBe(422);

    const bad = await call(editor, 'POST', '/cms/journal/articles', {
      slug: `bad-body-${run}`,
      locale: 'en',
      title: 'A bad body',
      excerpt: 'No.',
      category_id: await categoryId('culture'),
      body: [text('Fine'), { kind: 'rich_text', content: { width: 'wide' } }],
      reason,
    });
    expect(bad.status).toBe(422);
    expect(await fieldErrors(bad)).toEqual(['body.1.content.body']);

    const missing = await call(editor, 'POST', '/cms/journal/articles', {
      slug: `no-category-${run}`,
      locale: 'en',
      title: 'No category',
      excerpt: 'No.',
      category_id: 32000,
      reason,
    });
    expect(missing.status).toBe(422);
  });

  test(
    'rule 9: a safety article needs a content.review_safety approver',
    lockingSiteQueue('shared', async () => {
      const safety = await article({ category_id: await categoryId('safety') });
      const byReviewer = await approved(safety, 'journal/articles');
      const refused = await step(reviewer, byReviewer, 'publish', 'journal/articles');
      expect(refused.status).toBe(422);
      expect((await json(refused)).errors).toEqual([
        expect.objectContaining({ message: expect.stringContaining('safety_review') }),
      ]);
      const back = await json(await step(reviewer, byReviewer, 'return', 'journal/articles'));
      const byExpert = await approved(back, 'journal/articles', expert);
      expect((await step(expert, byExpert, 'publish', 'journal/articles')).status).toBe(200);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'Q3: a medical or legal review is approved by a content.review_legal holder, who becomes its reviewer',
    lockingSiteQueue('shared', async () => {
      const medical = await article({ medical_or_legal_review: true });
      const submitted = await json(await step(editor, medical, 'submit', 'journal/articles'));
      const refused = await step(reviewer, submitted, 'approve', 'journal/articles');
      expect(refused.status).toBe(403);
      const ok = await json(await step(expert, submitted, 'approve', 'journal/articles'));
      expect(ok).toMatchObject({ status: 'approved', reviewer_id: expert.adminId });
      expect((await step(expert, ok, 'publish', 'journal/articles')).status).toBe(200);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'Q6: one published featured article per locale; rule 13: a slug change leaves a 301',
    lockingSiteQueue('shared', async () => {
      let first = await article({ is_featured: true });
      first = await json(
        await step(
          reviewer,
          await approved(first, 'journal/articles'),
          'publish',
          'journal/articles',
        ),
      );
      expect(first.status).toBe('published');

      // Featuring a second while the first is published and featured.
      const second = await article();
      const featured = await call(
        editor,
        'PATCH',
        `/cms/journal/articles/${String(second.id)}`,
        { is_featured: true, reason },
        String(second.etag),
      );
      expect(featured.status).toBe(409);
      expect((await json(featured)).detail).toBe('Another journal article is featured.');

      // A second featured draft made before the first published meets the index when it publishes.
      await database.db.execute(sql`
      UPDATE journal_articles SET is_featured = true WHERE id = ${String(second.id)}::uuid`);
      const [fresh] = await database.db.execute<{ version: number; status: string }>(sql`
      SELECT version, status FROM journal_articles WHERE id = ${String(second.id)}::uuid`);
      const secondOk = await approved(
        { ...second, etag: `${fresh!.version}-${fresh!.status}` },
        'journal/articles',
      );
      const clash = await step(reviewer, secondOk, 'publish', 'journal/articles');
      expect(clash.status).toBe(409);
      expect((await json(clash)).detail).toBe('Another journal article is featured.');

      // Rule 13 on the published article.
      const renamed = await call(
        editor,
        'PATCH',
        `/cms/journal/articles/${String(first.id)}`,
        { slug: `renamed-${run}`, is_featured: false, reason },
        String(first.etag),
      );
      expect(renamed.status).toBe(200);
      const [redirect] = await database.db.execute<{ to_target: string }>(sql`
      SELECT to_target FROM redirects WHERE from_path = ${`/journal/${String(first.slug)}`}`);
      expect(redirect?.to_target).toBe(`/journal/renamed-${run}`);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // Each operation by its own path (the contract freeze, MOD-19 §4.1, reads literal paths) ------

  test(
    'an article through every step: submit, approve, publish, unpublish; native review, schedule, return, archive',
    lockingSiteQueue('shared', async () => {
      const live = await article();
      const liveId = String(live.id);
      const submitted = await json(
        await call(
          editor,
          'POST',
          `/cms/journal/articles/${liveId}/submit`,
          { reason },
          String(live.etag),
        ),
      );
      expect(submitted.status).toBe('in_review');
      const ok = await json(
        await call(
          reviewer,
          'POST',
          `/cms/journal/articles/${liveId}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      expect(ok.status).toBe('approved');
      const published = await json(
        await call(
          reviewer,
          'POST',
          `/cms/journal/articles/${liveId}/publish`,
          { reason },
          String(ok.etag),
        ),
      );
      expect(published.status).toBe('published');
      const off = await json(
        await call(
          reviewer,
          'POST',
          `/cms/journal/articles/${liveId}/unpublish`,
          { reason },
          String(published.etag),
        ),
      );
      expect(off.status).toBe('archived');
      expect(await auditOf(liveId)).toEqual([
        'cms.article.create',
        'cms.article.submit',
        'cms.article.approve',
        'cms.article.publish',
        'cms.article.unpublish',
      ]);

      const pcm = await article({ locale: 'pcm', title: 'Dating wey get intention' });
      const pcmId = String(pcm.id);
      const pcmIn = await json(
        await call(
          editor,
          'POST',
          `/cms/journal/articles/${pcmId}/submit`,
          { reason },
          String(pcm.etag),
        ),
      );
      const pcmOk = await json(
        await call(
          reviewer,
          'POST',
          `/cms/journal/articles/${pcmId}/approve`,
          { reason },
          String(pcmIn.etag),
        ),
      );
      const reviewed = await json(
        await call(
          reviewer,
          'POST',
          `/cms/journal/articles/${pcmId}/native-review`,
          { reason },
          String(pcmOk.etag),
        ),
      );
      expect(reviewed.native_reviewed_by).toBe(reviewer.adminId);
      const scheduled = await json(
        await call(
          reviewer,
          'POST',
          `/cms/journal/articles/${pcmId}/schedule`,
          { publish_at: new Date(Date.now() + 86_400_000).toISOString(), reason },
          String(reviewed.etag),
        ),
      );
      expect(scheduled.status).toBe('scheduled');
      const returned = await json(
        await call(
          reviewer,
          'POST',
          `/cms/journal/articles/${pcmId}/return`,
          { reason },
          String(scheduled.etag),
        ),
      );
      expect(returned.status).toBe('draft');
      const archived = await json(
        await call(
          editor,
          'POST',
          `/cms/journal/articles/${pcmId}/archive`,
          { reason },
          String(returned.etag),
        ),
      );
      expect(archived.status).toBe('archived');

      const one = await json(await call(editor, 'GET', `/cms/journal/articles/${pcmId}`));
      expect(one).toMatchObject({ id: pcmId, status: 'archived', locale: 'pcm' });
      const listed = await json(
        await call(editor, 'GET', '/cms/journal/articles?locale=pcm&limit=100'),
      );
      expect((listed.items as Json[]).some((item) => item.id === pcmId)).toBe(true);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('each collection reads one row and restores a revision as a new draft', async () => {
    const faq = await json(
      await call(editor, 'POST', '/cms/faqs', {
        locale: 'en',
        question: `Who reads this ${run}?`,
        answer_md: 'First answer.',
        reason,
      }),
    );
    rows.push({ table: 'faqs', id: String(faq.id) });
    const faqId = String(faq.id);
    const faqEdited = await json(
      await call(
        editor,
        'PATCH',
        `/cms/faqs/${faqId}`,
        { answer_md: 'Second answer.', reason },
        String(faq.etag),
      ),
    );
    expect(await json(await call(editor, 'GET', `/cms/faqs/${faqId}`))).toMatchObject({
      id: faqId,
      answer_md: 'Second answer.',
    });
    const faqHistory = (await json(await call(editor, 'GET', `/cms/faqs/${faqId}/revisions`)))
      .items as Json[];
    expect(faqHistory.length).toBe(2);
    const faqRestored = await json(
      await call(
        editor,
        'POST',
        `/cms/faqs/${faqId}/revisions/${String(faqHistory[faqHistory.length - 1]!.id)}/restore`,
        { reason },
        String(faqEdited.etag),
      ),
    );
    expect(faqRestored).toMatchObject({ status: 'draft', version: 3, answer_md: 'First answer.' });

    const item = await coverage({ title: `Restorable ${run}` });
    const itemId = String(item.id);
    const itemEdited = await json(
      await call(
        editor,
        'PATCH',
        `/cms/press/${itemId}`,
        { title: `Renamed ${run}`, reason },
        String(item.etag),
      ),
    );
    expect(await json(await call(editor, 'GET', `/cms/press/${itemId}`))).toMatchObject({
      id: itemId,
      title: `Renamed ${run}`,
    });
    const pressList = await json(await call(editor, 'GET', '/cms/press?kind=coverage&limit=100'));
    expect((pressList.items as Json[]).some((row) => row.id === itemId)).toBe(true);
    const pressHistory = (await json(await call(editor, 'GET', `/cms/press/${itemId}/revisions`)))
      .items as Json[];
    expect(pressHistory.length).toBe(2);
    const pressRestored = await json(
      await call(
        editor,
        'POST',
        `/cms/press/${itemId}/revisions/${String(pressHistory[pressHistory.length - 1]!.id)}/restore`,
        { reason },
        String(itemEdited.etag),
      ),
    );
    expect(pressRestored).toMatchObject({
      status: 'draft',
      version: 3,
      title: `Restorable ${run}`,
    });

    const draft = await article({ title: 'First title' });
    const draftId = String(draft.id);
    const draftEdited = await json(
      await call(
        editor,
        'PATCH',
        `/cms/journal/articles/${draftId}`,
        { title: 'Second title', reason },
        String(draft.etag),
      ),
    );
    const articleHistory = (
      await json(await call(editor, 'GET', `/cms/journal/articles/${draftId}/revisions`))
    ).items as Json[];
    expect(articleHistory.length).toBe(2);
    const articleRestored = await json(
      await call(
        editor,
        'POST',
        `/cms/journal/articles/${draftId}/revisions/${String(articleHistory[articleHistory.length - 1]!.id)}/restore`,
        { reason },
        String(draftEdited.etag),
      ),
    );
    expect(articleRestored).toMatchObject({ status: 'draft', version: 3, title: 'First title' });
    expect(await auditOf(faqId)).toEqual(['cms.faq.create', 'cms.faq.update', 'cms.faq.restore']);
    expect(await auditOf(itemId)).toEqual([
      'cms.press.create',
      'cms.press.update',
      'cms.press.restore',
    ]);
    expect(await auditOf(draftId)).toEqual([
      'cms.article.create',
      'cms.article.update',
      'cms.article.restore',
    ]);
  });

  // Categories and authors ---------------------------------------------------------------------

  test('Q4: categories are listed and change their sort and active flag only, with If-Match', async () => {
    await withSharedTablesLock(async () => {
      const list = await json(await call(editor, 'GET', '/cms/journal/categories'));
      const items = list.items as Json[];
      expect(items.map((c) => c.slug)).toEqual(
        expect.arrayContaining(['safety', 'culture', 'product-news']),
      );
      const culture = items.find((c) => c.slug === 'culture')!;
      const path = `/cms/journal/categories/${String(culture.id)}`;
      expect((await call(editor, 'PATCH', path, { sort: 9, reason }, '0-0')).status).toBe(412);
      expect(
        (
          await call(
            editor,
            'PATCH',
            path,
            { requires_ts_review: true, reason },
            String(culture.etag),
          )
        ).status,
      ).toBe(422);
      const moved = await call(editor, 'PATCH', path, { sort: 9, reason }, String(culture.etag));
      expect(moved.status).toBe(200);
      const after = await json(moved);
      expect(after).toMatchObject({
        sort: 9,
        is_active: culture.is_active,
        etag: `9-${culture.is_active ? 1 : 0}`,
      });
      expect(moved.headers.get('etag')).toBe(`"${String(after.etag)}"`);
      // Put it back.
      const back = await call(
        editor,
        'PATCH',
        path,
        { sort: Number(culture.sort), reason },
        String(after.etag),
      );
      expect(back.status).toBe(200);
      expect((await auditOf(String(culture.id))).slice(-2)).toEqual([
        'cms.category.update',
        'cms.category.update',
      ]);
    }, url);
  });

  test('Q5: an author: a photo needs its consent; edits take If-Match on updated_at', async () => {
    const noConsent = await call(editor, 'POST', '/cms/authors', {
      name: 'Synthetic Author',
      photo_id: crypto.randomUUID(),
      reason,
    });
    expect(noConsent.status).toBe(422);

    const res = await call(editor, 'POST', '/cms/authors', {
      name: `Synthetic Author ${letters}`,
      role_key: 'journal.role.editor',
      reason,
    });
    expect(res.status).toBe(201);
    const author = await json(res);
    authors.push(String(author.id));
    expect(res.headers.get('etag')).toBe(`"${String(author.etag)}"`);

    const one = await call(editor, 'GET', `/cms/authors/${String(author.id)}`);
    expect((await json(one)).etag).toBe(author.etag);

    const path = `/cms/authors/${String(author.id)}`;
    expect((await call(editor, 'PATCH', path, { is_active: false, reason })).status).toBe(428);
    expect((await call(editor, 'PATCH', path, { is_active: false, reason }, '1')).status).toBe(412);
    const photo = await call(
      editor,
      'PATCH',
      path,
      { photo_id: crypto.randomUUID(), reason },
      String(author.etag),
    );
    expect(photo.status).toBe(422);
    expect(await fieldErrors(photo)).toEqual(['consent_ref']);
    const edited = await call(
      editor,
      'PATCH',
      path,
      { is_active: false, reason },
      String(author.etag),
    );
    expect(edited.status).toBe(200);
    const after = await json(edited);
    expect(after).toMatchObject({ is_active: false });
    expect(after.etag).not.toBe(author.etag);
    // The old tag no longer writes.
    expect(
      (await call(editor, 'PATCH', path, { is_active: true, reason }, String(author.etag))).status,
    ).toBe(412);

    const inactive = await json(
      await call(editor, 'GET', '/cms/authors?is_active=false&limit=100'),
    );
    expect((inactive.items as Json[]).some((a) => a.id === author.id)).toBe(true);
    expect(await auditOf(String(author.id))).toEqual(['cms.author.create', 'cms.author.update']);
  });

  test('reads and writes need content.manage', async () => {
    const outsider = await makeAdmin('outsider', ['audit.read']);
    expect((await call(outsider, 'GET', '/cms/faqs')).status).toBe(403);
    expect((await call(outsider, 'GET', '/cms/journal/categories')).status).toBe(403);
    expect(
      (await call(outsider, 'POST', '/cms/authors', { name: 'Nobody here', reason })).status,
    ).toBe(403);
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import type { AuditContext, Scope } from '../admin-access';
import { postgresHelpStore } from '../help';
import { postgresSupportStore } from '../support';
import {
  postgresAdminHelpStore,
  postgresFeedbackStore,
  postgresSupportMacroStore,
  type HelpAdminActor,
} from './index';

// MOD-14-API-04 (P-0572; ADM A27; plan §4.1, rule 2; TRX-357) on PostgreSQL, as the admin API:
// categories with their row ETag; an article from draft to published through the database's
// workflow triggers, the member help centre (#530's store) reading the live revision; the
// two-person rule for approval and publication; the safety category's reviewer; the native review
// of pcm and fr; an edit returning a published article to draft with a new version; support macros
// apart from the safety ones; feedback in the admin's scope with its weeks; "No, then a chat" per
// article (P-1208, GAP-MOD14-63). Each write's audit row is checked. Fixtures are written by the owner and removed afterwards (the audit log stays).

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!adminUrl || !memberUrl || !ownerUrl)('help admin on PostgreSQL', () => {
  let admin: Database;
  let member: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const users: string[] = [];
  const articles: string[] = [];
  const categories: number[] = [];
  const tickets: string[] = [];
  let category = '';
  const GLOBAL: Scope[] = [{ kind: 'global', value: null }];
  const literal = (values: readonly string[]) => `{${values.join(',')}}`;

  beforeAll(async () => {
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    category = `t_${run}`;
    const [c] = await owner<{ id: number }[]>`
      INSERT INTO help_categories (key, title_key, icon, sort)
      VALUES (${category}, 'help.cat.test', 'info', 90) RETURNING id::int AS id`;
    categories.push(c!.id);
  });

  afterAll(async () => {
    if (articles.length > 0) {
      await owner`DELETE FROM support_tickets WHERE help_article_id = ANY(${literal(articles)}::uuid[])`;
      await owner`DELETE FROM help_article_votes WHERE article_id = ANY(${literal(articles)}::uuid[])`;
      // Clean-up only: content_revisions is append-only (as in the member help suite).
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM help_articles WHERE id = ANY(${literal(articles)}::uuid[])`;
        await tx`DELETE FROM content_revisions WHERE entity_type = 'help_articles'
                    AND entity_id = ANY(${literal(articles)}::text[])`;
      });
    }
    await owner`DELETE FROM help_categories WHERE key LIKE ${`t%_${run}`}`;
    await owner`DELETE FROM admin_macros WHERE name LIKE ${`t ${run} %`}`;
    await owner`DELETE FROM feedback WHERE screen_code = ${`t_${run}`}`;
    if (tickets.length > 0) {
      await owner`DELETE FROM support_tickets WHERE id = ANY(${literal(tickets)}::uuid[])`;
    }
    if (users.length > 0) {
      await owner`DELETE FROM support_client_ids WHERE user_id = ANY(${literal(users)}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${literal(users)}::uuid[])`;
    }
    await owner.end();
    await admin.close();
    await member.close();
  });

  const newAdmin = async (name: string) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`helpadm.${run}.${admins.length}@1minit.com`}, 'Real Name', ${name}, 'active',
              'not-a-real-hash')
      RETURNING id::text AS id`;
    admins.push(row!.id);
    return row!.id;
  };
  const newMember = async (country: string) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country)
      VALUES (${`helpadm.${run}.m${users.length}@example.test`}, ${country})
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };
  const actor = (adminId: string, permission = 'help.manage'): HelpAdminActor => ({
    adminId,
    permission,
    context: {
      actorKind: 'admin',
      adminId,
      permissionKey: permission,
      reason: 'Help centre integration test',
    } as AuditContext,
  });
  const help = () => postgresAdminHelpStore(admin);
  const macros = () => postgresSupportMacroStore(admin);
  const codeOf = (promise: Promise<unknown>) =>
    promise.then(
      () => 'ok',
      (error: unknown) => (error as { code?: string }).code ?? 'error',
    );
  const audits = async (targetType: string, id: string | number) =>
    (
      await owner<{ action: string; reason: string | null; permission_key: string | null }[]>`
        SELECT action, reason, permission_key FROM admin_audit_log
         WHERE target_type = ${targetType} AND target_id = ${String(id)}
         ORDER BY created_at, id`
    ).map((r) => ({ ...r }));
  const actions = async (targetType: string, id: string | number) =>
    (await audits(targetType, id)).map((r) => r.action);
  const draft = async (
    editor: string,
    name: string,
    extra: { locale?: 'en' | 'pcm' | 'fr'; category?: string; audience?: 'member' | 'staff' } = {},
  ) => {
    const row = await help().createArticle(actor(editor), {
      category_key: extra.category ?? category,
      slug: `t-${run}-${name}`,
      locale: extra.locale ?? 'en',
      title: `Article ${name}`,
      ...(extra.audience ? { audience: extra.audience } : {}),
      summary: 'A short summary',
      steps: ['Open settings', 'Tap help'],
    });
    articles.push(row.id);
    return row;
  };

  test('categories: create, change with the row ETag, a key in use is 409; each write audited', async () => {
    const editor = await newAdmin('Ada');
    const created = await help().createCategory(actor(editor), {
      key: `t2_${run}`,
      title_key: 'help.cat.test_two',
      icon: 'star',
      sort: 91,
    });
    categories.push(created.id);
    expect(created).toMatchObject({ key: `t2_${run}`, is_active: true, sort: 91, deep_link: null });
    expect((await help().categories()).map((c) => c.key)).toContain(`t2_${run}`);

    expect(
      await codeOf(
        help().createCategory(actor(editor), { key: `t2_${run}`, title_key: 'help.x', icon: 'a' }),
      ),
    ).toBe('duplicate');
    expect(
      await codeOf(help().patchCategory(actor(editor), created.id, 'stale', { icon: 'moon' })),
    ).toBe('precondition_failed');
    expect(
      await codeOf(
        help().patchCategory(actor(editor), created.id, created.etag, { key: 'safety' }),
      ),
    ).toBe('duplicate');
    // No change writes nothing.
    expect(
      await help().patchCategory(actor(editor), created.id, created.etag, { icon: 'star' }),
    ).toEqual(created);

    const changed = await help().patchCategory(actor(editor), created.id, created.etag, {
      icon: 'moon',
      is_active: false,
    });
    expect(changed).toMatchObject({ icon: 'moon', is_active: false });
    expect(changed.etag).not.toBe(created.etag);
    expect(
      await codeOf(help().patchCategory(actor(editor), 32000, changed.etag, { sort: 1 })),
    ).toBe('not_found');
    const rows = await audits('help_categories', created.id);
    expect(rows.map((r) => r.action)).toEqual(['help.category.create', 'help.category.update']);
    expect(rows.every((r) => r.reason === 'Help centre integration test')).toBe(true);
  });

  test('an article from draft to published: submit, approve (last_reviewed_at), publish writes the live revision members read; each step audited', async () => {
    const editor = await newAdmin('Bola');
    const reviewer = await newAdmin('Chidi');
    const created = await draft(editor, 'flow');
    expect(created).toMatchObject({
      status: 'draft',
      version: 1,
      updated_by: editor,
      created_by: editor,
      category_key: category,
      steps: ['Open settings', 'Tap help'],
      platforms: ['all'],
      live_revision_id: null,
    });
    expect(await help().article(created.id)).toEqual(created);
    expect(await help().categoryKeyOf(created.id)).toBe(category);
    expect((await help().articles({ category, status: 'draft' }, 50)).map((a) => a.id)).toContain(
      created.id,
    );
    expect(await codeOf(help().step(actor(reviewer), created.id, 'publish'))).toBe('illegal_state');

    const submitted = await help().step(actor(editor), created.id, 'submit');
    expect(submitted).toMatchObject({ status: 'in_review', updated_by: editor });
    expect(submitted.submitted_at).not.toBeNull();
    // Only a draft is submitted: a second submit is refused and writes nothing.
    expect(await codeOf(help().step(actor(editor), created.id, 'submit'))).toBe('illegal_state');

    const approved = await help().step(actor(reviewer, 'content.review'), created.id, 'approve');
    expect(approved).toMatchObject({
      status: 'approved',
      approved_by: reviewer,
      updated_by: editor,
    });
    expect(approved.last_reviewed_at).not.toBeNull();
    expect(approved.approved_at).not.toBeNull();

    const published = await help().step(actor(reviewer), created.id, 'publish');
    expect(published).toMatchObject({ status: 'published', published_by: reviewer });
    expect(published.live_revision_id).not.toBeNull();
    const [revision] = await owner<{ kind: string; created_by: string; title: string }[]>`
      SELECT kind, created_by::text AS created_by, data ->> 'title' AS title
        FROM content_revisions WHERE id = ${published.live_revision_id!}::uuid
         AND entity_type = 'help_articles' AND entity_id = ${created.id}`;
    expect({ ...revision }).toEqual({
      kind: 'publish',
      created_by: reviewer,
      title: 'Article flow',
    });

    const read = await postgresHelpStore(member).get(`t-${run}-flow`, 'en');
    expect(read).toMatchObject({ title: 'Article flow', category_key: category, fallback: false });

    expect(await actions('help_articles', created.id)).toEqual([
      'help.article.create',
      'help.article.submit',
      'help.article.approve',
      'help.article.publish',
    ]);
    const rows = await audits('help_articles', created.id);
    expect(rows.map((r) => r.permission_key)).toEqual([
      'help.manage',
      'help.manage',
      'content.review',
      'help.manage',
    ]);
  });

  test('the two-person rule: the last editor cannot approve or publish (403)', async () => {
    const editor = await newAdmin('Dayo');
    const reviewer = await newAdmin('Efe');
    const created = await draft(editor, 'twoperson');
    await help().step(actor(editor), created.id, 'submit');
    expect(await codeOf(help().step(actor(editor, 'content.review'), created.id, 'approve'))).toBe(
      'permission',
    );
    await help().step(actor(reviewer, 'content.review'), created.id, 'approve');
    expect(await codeOf(help().step(actor(editor), created.id, 'publish'))).toBe('permission');
    expect((await help().article(created.id))!.status).toBe('approved');
    // The refusals wrote nothing.
    expect(await actions('help_articles', created.id)).toEqual([
      'help.article.create',
      'help.article.submit',
      'help.article.approve',
    ]);
  });

  test('a safety article: approve without content.review_safety is 403, with it OK', async () => {
    const editor = await newAdmin('Funke');
    const reviewer = await newAdmin('Gbenga');
    const created = await draft(editor, 'safety', { category: 'safety' });
    expect(await help().categoryKeyOf(created.id)).toBe('safety');
    await help().step(actor(editor), created.id, 'submit');
    expect(
      await codeOf(help().step(actor(reviewer, 'content.review'), created.id, 'approve')),
    ).toBe('permission');
    const approved = await help().step(
      actor(reviewer, 'content.review_safety'),
      created.id,
      'approve',
    );
    expect(approved.status).toBe('approved');
    // The other way round: a safety reviewer's permission does not approve another category.
    const other = await draft(editor, 'notsafety');
    await help().step(actor(editor), other.id, 'submit');
    expect(
      await codeOf(help().step(actor(reviewer, 'content.review_safety'), other.id, 'approve')),
    ).toBe('permission');
    const rows = await audits('help_articles', created.id);
    expect(rows.at(-1)).toMatchObject({
      action: 'help.article.approve',
      permission_key: 'content.review_safety',
    });
  });

  test('pcm needs a native review: approve without it is 409, after it OK; en has none', async () => {
    const editor = await newAdmin('Hauwa');
    const reviewer = await newAdmin('Ike');
    const native = await newAdmin('Jide');
    const pcm = await draft(editor, 'native', { locale: 'pcm' });
    await help().step(actor(editor), pcm.id, 'submit');
    expect(await codeOf(help().step(actor(reviewer, 'content.review'), pcm.id, 'approve'))).toBe(
      'illegal_state',
    );
    const reviewed = await help().step(actor(native, 'content.review'), pcm.id, 'native_review');
    expect(reviewed).toMatchObject({ status: 'in_review', native_reviewed_by: native });
    expect(reviewed.native_reviewed_at).not.toBeNull();
    await help().step(actor(reviewer, 'content.review'), pcm.id, 'approve');
    const published = await help().step(actor(reviewer), pcm.id, 'publish');
    expect(published.status).toBe('published');
    expect(
      await codeOf(help().step(actor(native, 'content.review'), pcm.id, 'native_review')),
    ).toBe('illegal_state');
    expect(await actions('help_articles', pcm.id)).toEqual([
      'help.article.create',
      'help.article.submit',
      'help.article.native_review',
      'help.article.approve',
      'help.article.publish',
    ]);

    // An edit voids the native review: the text it approved is gone.
    const pcm2 = await draft(editor, 'native-edit', { locale: 'pcm' });
    await help().step(actor(editor), pcm2.id, 'submit');
    const reviewed2 = await help().step(actor(native, 'content.review'), pcm2.id, 'native_review');
    expect(reviewed2.native_reviewed_at).not.toBeNull();
    const edited = await help().patchArticle(actor(editor), pcm2.id, String(reviewed2.version), {
      title: 'Article native, changed',
    });
    expect(edited).toMatchObject({
      status: 'draft',
      native_reviewed_by: null,
      native_reviewed_at: null,
    });
    await help().step(actor(editor), pcm2.id, 'submit');
    expect(await codeOf(help().step(actor(reviewer, 'content.review'), pcm2.id, 'approve'))).toBe(
      'illegal_state',
    );
    expect((await help().article(pcm2.id))!.native_reviewed_at).toBeNull();

    const en = await draft(editor, 'english');
    expect(await codeOf(help().step(actor(native, 'content.review'), en.id, 'native_review'))).toBe(
      'illegal_state',
    );
  });

  test('the database refuses a published article with no last_reviewed_at (ck_help_reviewed, rule 2)', async () => {
    const editor = await newAdmin('Hadiza');
    const reviewer = await newAdmin('Inuwa');
    const row = await draft(editor, 'unreviewed');
    // Approved through the workflow, so approved → published is a move its trigger allows and the
    // check is what decides.
    await help().step(actor(editor), row.id, 'submit');
    await help().step(actor(reviewer, 'content.review'), row.id, 'approve');
    const refusal = await owner`
      UPDATE help_articles SET status = 'published', last_reviewed_at = NULL
       WHERE id = ${row.id}::uuid`.then(
      () => null,
      (error: { code?: string; constraint_name?: string }) => error,
    );
    expect(refusal).toMatchObject({ code: '23514', constraint_name: 'ck_help_reviewed' });
    // With a review date the same write is allowed: the check is the only thing that refused it.
    await owner`
      UPDATE help_articles SET status = 'published', last_reviewed_at = now()
       WHERE id = ${row.id}::uuid`;
  });

  test('fr needs a native review as pcm does: approve without it is 409, after it OK (rule 2)', async () => {
    const editor = await newAdmin('Hawa');
    const reviewer = await newAdmin('Ifeoma');
    const native = await newAdmin('Jules');
    const fr = await draft(editor, 'native-fr', { locale: 'fr' });
    await help().step(actor(editor), fr.id, 'submit');
    expect(await codeOf(help().step(actor(reviewer, 'content.review'), fr.id, 'approve'))).toBe(
      'illegal_state',
    );
    const reviewed = await help().step(actor(native, 'content.review'), fr.id, 'native_review');
    expect(reviewed).toMatchObject({ status: 'in_review', native_reviewed_by: native });
    await help().step(actor(reviewer, 'content.review'), fr.id, 'approve');
    expect((await help().step(actor(reviewer), fr.id, 'publish')).status).toBe('published');
  });

  test('an edit of a published article: back to draft with a new version, the live revision still served; archive takes it offline', async () => {
    const editor = await newAdmin('Kemi');
    const reviewer = await newAdmin('Lami');
    const second = await newAdmin('Musa');
    const created = await draft(editor, 'edit');
    await help().step(actor(editor), created.id, 'submit');
    await help().step(actor(reviewer, 'content.review'), created.id, 'approve');
    const published = await help().step(actor(reviewer), created.id, 'publish');

    expect(
      await codeOf(help().patchArticle(actor(second), created.id, '7', { title: 'New title' })),
    ).toBe('precondition_failed');
    // No change writes nothing.
    expect(
      await help().patchArticle(actor(second), created.id, '1', { title: 'Article edit' }),
    ).toEqual(published);
    const edited = await help().patchArticle(actor(second), created.id, '1', {
      title: 'New title',
      platforms: ['ios', 'android'],
      applies_to_plans: ['premium'],
    });
    expect(edited).toMatchObject({
      status: 'draft',
      version: 2,
      title: 'New title',
      updated_by: second,
      approved_by: null,
      platforms: ['ios', 'android'],
      applies_to_plans: ['premium'],
      live_revision_id: published.live_revision_id,
    });
    expect((await postgresHelpStore(member).get(`t-${run}-edit`, 'en'))?.title).toBe(
      'Article edit',
    );
    expect(
      await codeOf(
        help().patchArticle(actor(second), created.id, '2', { related_ids: [created.id] }),
      ),
    ).toBe('validation');
    expect(
      await codeOf(
        help().patchArticle(actor(second), created.id, '2', { category_key: 'no_such_category' }),
      ),
    ).toBe('validation');
    // A well-formed id that is no article.
    expect(
      await codeOf(
        help().patchArticle(actor(second), created.id, '2', {
          related_ids: ['00000000-0000-4000-8000-000000000000'],
        }),
      ),
    ).toBe('validation');
    const other = await draft(editor, 'edit-other');
    expect(
      await codeOf(help().patchArticle(actor(second), other.id, '1', { slug: `t-${run}-edit` })),
    ).toBe('duplicate');

    const archived = await help().step(actor(editor), created.id, 'archive');
    expect(archived).toMatchObject({ status: 'archived', live_revision_id: null });
    expect(await postgresHelpStore(member).get(`t-${run}-edit`, 'en')).toBeNull();
    expect(await codeOf(help().step(actor(editor), created.id, 'archive'))).toBe('illegal_state');
    expect(await actions('help_articles', created.id)).toEqual([
      'help.article.create',
      'help.article.submit',
      'help.article.approve',
      'help.article.publish',
      'help.article.update',
      'help.article.archive',
    ]);
  });

  test('staff help (P-1201): A27 writes and filters the audience; the staff reads serve live staff articles only, the member reads never', async () => {
    const editor = await newAdmin('Ngozi');
    const reviewer = await newAdmin('Obi');
    const live = async (row: { id: string }) => {
      await help().step(actor(editor), row.id, 'submit');
      await help().step(actor(reviewer, 'content.review'), row.id, 'approve');
      return help().step(actor(reviewer), row.id, 'publish');
    };
    const staff = await draft(editor, 'staff', { audience: 'staff' });
    expect(staff).toMatchObject({ audience: 'staff', status: 'draft' });
    const memberArticle = await draft(editor, 'member-default');
    expect(memberArticle.audience).toBe('member');
    const staffDraft = await draft(editor, 'staff-draft', { audience: 'staff' });
    const staffGone = await draft(editor, 'staff-gone', { audience: 'staff' });

    // A draft staff article is in A27 but not in the staff reads.
    const staffIds = async () => (await help().staffArticles()).map((a) => a.id);
    expect(await staffIds()).not.toContain(staff.id);
    expect(await help().staffArticle(staff.id)).toBeNull();

    const published = await live(staff);
    await live(memberArticle);
    await live(staffGone);
    await help().step(actor(editor), staffGone.id, 'archive');
    expect(published.audience).toBe('staff');

    // A27's list filters by audience.
    const listed = async (audience: 'member' | 'staff') =>
      (await help().articles({ category, audience }, 50)).map((a) => [a.id, a.audience]);
    expect(await listed('staff')).toEqual(
      expect.arrayContaining([
        [staff.id, 'staff'],
        [staffDraft.id, 'staff'],
        [staffGone.id, 'staff'],
      ]),
    );
    // Other tests' articles share the category: every row is checked by its audience.
    expect((await listed('staff')).every(([, audience]) => audience === 'staff')).toBe(true);
    expect((await listed('staff')).map(([id]) => id)).not.toContain(memberArticle.id);
    const members = await listed('member');
    expect(members.every(([, audience]) => audience === 'member')).toBe(true);
    expect(members.map(([id]) => id)).toContain(memberArticle.id);
    for (const id of [staff.id, staffDraft.id, staffGone.id]) {
      expect(members.map(([row]) => row)).not.toContain(id);
    }

    // The staff reads: the live staff article, from its live revision; never a draft, an archived
    // article or a member article.
    const ids = await staffIds();
    expect(ids).toContain(staff.id);
    for (const id of [staffDraft.id, staffGone.id, memberArticle.id]) expect(ids).not.toContain(id);
    const read = await help().staffArticle(staff.id);
    expect(read).toEqual({
      id: staff.id,
      slug: `t-${run}-staff`,
      locale: 'en',
      category_key: category,
      title: 'Article staff',
      summary: 'A short summary',
      last_reviewed_at: expect.any(String),
      steps: ['Open settings', 'Tap help'],
      body_md: null,
    });
    for (const id of [staffDraft.id, staffGone.id, memberArticle.id]) {
      expect(await help().staffArticle(id)).toBeNull();
    }
    expect(await help().staffArticle('00000000-0000-4000-8000-000000000000')).toBeNull();

    // The member reads never see it.
    const memberHelp = postgresHelpStore(member);
    expect(await memberHelp.get(`t-${run}-staff`, 'en')).toBeNull();
    const memberSlugs = (
      await memberHelp.list({ locale: 'en', words: [], categoryKey: category }, 50)
    ).map((a) => a.slug);
    expect(memberSlugs).toContain(`t-${run}-member-default`);
    expect(memberSlugs).not.toContain(`t-${run}-staff`);

    // An edit that moves it to member is audited with the audience and serves nobody until it is
    // published again as a member article.
    const moved = await help().patchArticle(actor(editor), staff.id, '1', { audience: 'member' });
    expect(moved).toMatchObject({ audience: 'member', status: 'draft', version: 2 });
    expect(await help().staffArticle(staff.id)).toBeNull();
    expect(await memberHelp.get(`t-${run}-staff`, 'en')).toBeNull();
    await live(moved);
    expect((await memberHelp.get(`t-${run}-staff`, 'en'))?.title).toBe('Article staff');
    const [update] = await owner<{ before: unknown; after: unknown }[]>`
      SELECT before, after FROM admin_audit_log
       WHERE target_type = 'help_articles' AND target_id = ${staff.id}
         AND action = 'help.article.update'`;
    // Only changed fields are kept (DEC-054); the audience is a plain value.
    expect(update!.before).toMatchObject({ audience: 'staff' });
    expect(update!.after).toMatchObject({ audience: 'member' });
  });

  test('support macros: create, change and delete with {nickname}; a name in use is 409; safety macros never seen', async () => {
    const manager = await newAdmin('Nneka');
    const ctx = actor(manager, 'macros.manage');
    const [safety] = await owner<{ id: string }[]>`
      INSERT INTO admin_macros (domain, name, decision, reason_code)
      VALUES ('safety', ${`t ${run} safety`}, 'warn', 'scan_reason') RETURNING id::text AS id`;
    const { macro, version } = await macros().create(ctx, {
      name: `t ${run} hello`,
      body: { en: 'Hello {nickname}, thanks for writing.', pcm: 'How far {nickname}' },
      topic_key: 'billing',
    });
    expect(macro).toMatchObject({
      name: `t ${run} hello`,
      body: { en: 'Hello {nickname}, thanks for writing.', pcm: 'How far {nickname}' },
      topic_key: 'billing',
      is_active: true,
    });
    const mine = (await macros().list()).filter((m) => m.name.startsWith(`t ${run} `));
    expect(mine.map((m) => m.name)).toEqual([`t ${run} hello`]);
    expect(await macros().list(false)).not.toContainEqual(
      expect.objectContaining({ id: macro.id }),
    );

    expect(
      await codeOf(macros().create(ctx, { name: `t ${run} hello`, body: { en: 'Again' } })),
    ).toBe('duplicate');
    expect(await codeOf(macros().patch(ctx, macro.id, 'stale', { is_active: false }))).toBe(
      'precondition_failed',
    );
    expect(await codeOf(macros().patch(ctx, safety!.id, version, { is_active: false }))).toBe(
      'not_found',
    );
    expect(await macros().patch(ctx, macro.id, version, { topic_key: 'billing' })).toEqual({
      macro,
      version,
    });
    const changed = await macros().patch(ctx, macro.id, version, {
      is_active: false,
      body: { en: 'Hi {nickname}' },
    });
    expect(changed.macro).toMatchObject({ is_active: false, body: { en: 'Hi {nickname}' } });
    expect(changed.version).not.toBe(version);

    expect(await codeOf(macros().remove(ctx, safety!.id))).toBe('not_found');
    await macros().remove(ctx, macro.id);
    expect((await macros().list()).map((m) => m.id)).not.toContain(macro.id);
    expect(await actions('admin_macros', macro.id)).toEqual([
      'support.macro.create',
      'support.macro.update',
      'support.macro.delete',
    ]);
    expect(await actions('admin_macros', safety!.id)).toEqual([]);
  });

  test('reply macros (P-0761): list(true), which GET /support/reply-macros serves, is the active support macros only; never an inactive one, never a safety one', async () => {
    const manager = await newAdmin('Ebuka');
    const ctx = actor(manager, 'macros.manage');
    const [safety] = await owner<{ id: string }[]>`
      INSERT INTO admin_macros (domain, name, decision, reason_code, is_active)
      VALUES ('safety', ${`t ${run} r-safety`}, 'warn', 'scan_reason', true) RETURNING id::text AS id`;
    const on = await macros().create(ctx, { name: `t ${run} r-on`, body: { en: 'On {nickname}' } });
    const off = await macros().create(ctx, {
      name: `t ${run} r-off`,
      body: { en: 'Off' },
      is_active: false,
    });
    const ids = (await macros().list(true)).map((m) => m.id);
    expect(ids).toContain(on.macro.id);
    expect(ids).not.toContain(off.macro.id);
    expect(ids).not.toContain(safety!.id);
    await macros().remove(ctx, on.macro.id);
    await macros().remove(ctx, off.macro.id);
    await owner`DELETE FROM admin_macros WHERE id = ${safety!.id}::uuid`;
  });

  test('feedback: a country admin sees their members’ only, a global admin all; weekly counts and averages', async () => {
    const ng = await newMember('NG');
    const gh = await newMember('GH');
    const screen = `t_${run}`;
    const rows: [string | null, number, string][] = [
      [ng, 5, '2026-12-07T09:00:00Z'],
      [ng, 2, '2026-12-08T09:00:00Z'],
      [gh, 4, '2026-12-14T09:00:00Z'],
      [null, 1, '2026-12-15T09:00:00Z'],
    ];
    for (const [user, rating, at] of rows) {
      await owner`
        INSERT INTO feedback (user_id, rating, text, screen_code, platform, app_version, created_at)
        VALUES (${user}::uuid, ${rating}, 'Nice app', ${screen}, 'ios', '1.2.0', ${at}::timestamptz)`;
    }
    const store = postgresFeedbackStore(admin);
    const NG: Scope[] = [{ kind: 'country', value: 'NG' }];

    const global = await store.list(GLOBAL, { screen }, 50);
    expect(global.map((f) => [f.member_id, f.rating])).toEqual([
      [null, 1],
      [gh, 4],
      [ng, 2],
      [ng, 5],
    ]);
    expect(Object.keys(global[0]!).sort()).toEqual(
      [
        'app_version',
        'created_at',
        'id',
        'member_id',
        'platform',
        'position',
        'rating',
        'screen_code',
        'text',
        'ticket_id',
      ].sort(),
    );
    expect((await store.list(NG, { screen }, 50)).map((f) => f.member_id)).toEqual([ng, ng]);
    expect(await store.list([], { screen }, 50)).toEqual([]);
    expect((await store.list(GLOBAL, { screen, rating: 4 }, 50)).map((f) => f.member_id)).toEqual([
      gh,
    ]);
    expect(
      (
        await store.list(
          GLOBAL,
          { screen, from: '2026-12-08T00:00:00Z', to: '2026-12-15T00:00:00Z' },
          50,
        )
      ).map((f) => f.rating),
    ).toEqual([4, 2]);
    expect(await store.list(GLOBAL, { screen, platform: 'android', version: '1.2.0' }, 50)).toEqual(
      [],
    );

    // Keyset pages: one row a page, newest first.
    const first = await store.list(GLOBAL, { screen }, 1);
    expect(first).toHaveLength(2);
    const next = await store.list(
      GLOBAL,
      { screen, after: { at: first[0]!.position, id: first[0]!.id } },
      1,
    );
    expect(next[0]!.rating).toBe(4);

    expect(await store.weekly(GLOBAL, { screen })).toEqual([
      { week: '2026-W50', week_start: '2026-12-07', count: 2, average_rating: 3.5 },
      { week: '2026-W51', week_start: '2026-12-14', count: 2, average_rating: 2.5 },
    ]);
    expect(await store.weekly(NG, { screen })).toEqual([
      { week: '2026-W50', week_start: '2026-12-07', count: 2, average_rating: 3.5 },
    ]);
  });

  test('P-1323 (GAP-MOD14-43): a ticket from feedback is a feedback-channel ticket for its member, with the text as the first message; once per row, in scope, never for a gone member; audited', async () => {
    const ng = await newMember('NG');
    const screen = `t_${run}`;
    const feedbackRow = async (user: string | null, text: string | null) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO feedback (user_id, rating, text, screen_code, platform, app_version)
        VALUES (${user}::uuid, 2, ${text}, ${screen}, 'android', '1.2.0')
        RETURNING id::text AS id`;
      return row!.id;
    };
    const agent = await newAdmin('feedback agent');
    const store = postgresFeedbackStore(admin);
    const by = actor(agent, 'support.tickets');
    const withText = await feedbackRow(ng, 'The chat freezes when I send a photo');

    // Outside the admin's scope the row is not found, and nothing is written.
    expect(await codeOf(store.openTicket(by, [{ kind: 'country', value: 'GH' }], withText))).toBe(
      'not_found',
    );
    const { ticket_id } = await store.openTicket(by, [{ kind: 'country', value: 'NG' }], withText);
    tickets.push(ticket_id);
    const [ticket] = await owner<
      { user_id: string; channel: string; status: string; subject: string; due: boolean }[]
    >`
      SELECT user_id::text, channel::text, status::text, subject,
             reply_due_at IS NOT NULL AS due
        FROM support_tickets WHERE id = ${ticket_id}::uuid`;
    expect({ ...ticket }).toEqual({
      user_id: ng,
      channel: 'feedback',
      status: 'pending_agent',
      subject: `Feedback 2/5 · ${screen}`,
      due:
        (await owner`SELECT 1 FROM remote_config WHERE key = 'support.first_response_hours'`)
          .length > 0,
    });
    const messages = await owner<{ author_kind: string; author_user_id: string; body: string }[]>`
      SELECT author_kind::text, author_user_id::text, body FROM support_messages
       WHERE ticket_id = ${ticket_id}::uuid`;
    expect(messages.map((m) => ({ ...m }))).toEqual([
      { author_kind: 'member', author_user_id: ng, body: 'The chat freezes when I send a photo' },
    ]);
    const [linked] = await store.list(GLOBAL, { screen, platform: 'android' }, 50);
    expect(linked!.ticket_id).toBe(ticket_id);
    expect(await audits('feedback', withText)).toEqual([
      {
        action: 'support.ticket_from_feedback',
        reason: 'Help centre integration test',
        permission_key: 'support.tickets',
      },
    ]);

    // Once per row: a second open is 409 and writes nothing more.
    expect(await codeOf(store.openTicket(by, GLOBAL, withText))).toBe('already_requested');
    expect(await actions('feedback', withText)).toEqual(['support.ticket_from_feedback']);

    // A rating with no text opens a ticket with no message; a gone member's feedback opens none.
    const silent = await feedbackRow(ng, null);
    const second = await store.openTicket(by, GLOBAL, silent);
    tickets.push(second.ticket_id);
    expect(
      await owner`SELECT 1 FROM support_messages WHERE ticket_id = ${second.ticket_id}::uuid`,
    ).toHaveLength(0);
    const orphan = await feedbackRow(null, 'From a deleted account');
    expect(await codeOf(store.openTicket(by, GLOBAL, orphan))).toBe('illegal_state');
    expect(await actions('feedback', orphan)).toEqual([]);
  });

  test('GAP-MOD14-63: an article’s helpful_no_then_chat counts its No votes followed by a chat, in the read and the list', async () => {
    const editor = await newAdmin('Dayo');
    const created = await draft(editor, 'nochat');
    const other = await draft(editor, 'nochat-other');
    expect(created.helpful_no_then_chat).toBe(0);
    const [a, b, c, d] = [
      await newMember('NG'),
      await newMember('NG'),
      await newMember('NG'),
      await newMember('NG'),
    ];
    const votes: [string, string | null, boolean, boolean][] = [
      [created.id, a, false, true], // counted
      [created.id, b, false, false], // a No with no chat
      [created.id, c, true, true], // a Yes is never counted, chat or not
      [created.id, null, false, true], // a visitor's No then chat: counted
      [other.id, a, false, true], // another article's
    ];
    for (const [article, user, helpful, chat] of votes) {
      const hash = user ? null : new Uint8Array(32).fill(7);
      await owner`
        INSERT INTO help_article_votes (article_id, user_id, anon_device_hash, helpful, opened_chat)
        VALUES (${article}::uuid, ${user}::uuid, ${hash}, ${helpful}, ${chat})`;
    }
    const count = async (id: string) => ({
      read: (await help().article(id))!.helpful_no_then_chat,
      list: (await help().articles({ category, status: 'draft' }, 50)).find((x) => x.id === id)!
        .helpful_no_then_chat,
    });
    expect(await count(created.id)).toEqual({ read: 2, list: 2 });
    expect(await count(other.id)).toEqual({ read: 1, list: 1 });

    // The server's own mark: b opens a member chat from the article, b's No now counts.
    await postgresSupportStore(member).open(b, {
      clientId: crypto.randomUUID(),
      body: 'The article did not help',
      helpArticleId: created.id,
    });
    expect(await count(created.id)).toEqual({ read: 3, list: 3 });
    // d, with no vote, opening a chat from it counts nothing.
    await postgresSupportStore(member).open(d, {
      clientId: crypto.randomUUID(),
      body: 'Help',
      helpArticleId: created.id,
    });
    expect(await count(created.id)).toEqual({ read: 3, list: 3 });
    expect(await count(other.id)).toEqual({ read: 1, list: 1 });
  });
});

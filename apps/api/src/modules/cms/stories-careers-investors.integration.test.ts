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
import { postgresCmsCollectionsStore, postgresCmsStore } from './index';

// MOD-15-API-06b (P-0855, TRX-629): stories, careers and investor documents on a real database, as
// the admin API, through HTTP, each operation by its own path. Coordinator rulings of 23 Dec 2026:
// a story publishes only with the couple's consent (rule 8), in a locale they agreed to (Q1), with
// the text version both partners approved, which an edit of its text clears (Q2), and only their
// own photos (Q3); its consent panel shows no email; a withdrawal archives it, served snapshot and
// all. A job publishes only before it closes, and is scheduled only to publish before then (rule
// 12, Q4). An investor document with figures publishes only after a finance sign-off, which any
// edit clears (rule 17, Q5); a gated one only with internal-only media (Q6). Each write writes its
// one `cms.*` audit row. The consent flow itself is API-09's: here it is set up in the database.

const url = process.env.ADMIN_DATABASE_URL;
type Json = Record<string, unknown>;
interface Who {
  adminId: string;
  cookie: string;
}

describe.skipIf(!url)('MOD-15-API-06b: A29 stories, careers and investors', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let editor: Who;
  let reviewer: Who;
  let legal: Who;
  let finance: Who;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const rows: { table: string; id: string }[] = [];
  const mediaIds: string[] = [];
  const BASE = ['content.manage', 'content.review', 'content.publish'];
  const reason = 'checked against the content rules';
  const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();
  const inTwoDays = () => new Date(Date.now() + 2 * 86_400_000).toISOString();

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_cmss_${label}_${letters}`,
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
          email: `cmss.${label}.${run}@1minit.com`,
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
    legal = await makeAdmin('legal', [...BASE, 'content.review_legal']);
    finance = await makeAdmin('finance', ['content.finance_signoff']);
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
        },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = (table: string) => rows.filter((r) => r.table === table).map((r) => r.id);
          const uuids = (list: string[]) => sql`${`{${list.join(',')}}`}::uuid[]`;
          const all = rows.map((r) => r.id);
          await tx.execute(sql`DELETE FROM redirects WHERE from_path LIKE ${`%-${run}%`}`);
          await tx.execute(
            sql`DELETE FROM cms_publish_runs WHERE entity_id = ANY(${`{${all.join(',')}}`}::text[])`,
          );
          await tx.execute(
            sql`DELETE FROM story_consents WHERE story_id = ANY(${uuids(ids('stories'))})`,
          );
          await tx.execute(sql`DELETE FROM stories WHERE id = ANY(${uuids(ids('stories'))})`);
          await tx.execute(
            sql`DELETE FROM careers_jobs WHERE id = ANY(${uuids(ids('careers_jobs'))})`,
          );
          await tx.execute(
            sql`DELETE FROM investor_documents WHERE id = ANY(${uuids(ids('investor_documents'))})`,
          );
          await tx.execute(sql`DELETE FROM media_library WHERE id = ANY(${uuids(mediaIds)})`);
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
  /** The row of a 200 or 201, else the test fails with the problem it got. */
  const ok = async (res: Response, status = 200) => {
    const body = await json(res);
    expect({ status: res.status, body }).toEqual({ status, body: expect.anything() });
    return body;
  };
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);
  const fieldErrors = async (res: Response) =>
    ((await json(res)).errors as { path: string; message: string }[]).map((e) => e.path);
  const keep = (table: string, row: Json) => {
    rows.push({ table, id: String(row.id) });
    return row;
  };

  /**
   * A media row as the media API and `cms.media.process` would leave it: ready and processed
   * (P-0857: an image publishes only once processed), with alt text and a licence.
   */
  const medium = async (values: {
    kind?: string;
    licence?: string;
    consent?: boolean;
    internalOnly?: boolean;
  }) => {
    const [row] = (await database.db.execute(sql`
      INSERT INTO media_library (storage_key, kind, mime_type, bytes, alt_text_key, licence,
             licence_ref, consent_ref, is_real_member_or_model, internal_only, status,
             processed_at)
      VALUES (${`cms/${crypto.randomUUID()}/item.png`}, ${values.kind ?? 'image'}, 'image/png', 1,
              'alt.story', ${values.licence ?? 'owned'}, 'LIC-1',
              ${values.consent === false ? null : 'release-1'}, ${values.consent !== false},
              ${values.internalOnly === true}, 'ready', now())
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    mediaIds.push(row!.id);
    return row!.id;
  };

  /**
   * What the consent flow (API-09) leaves on a story: both partners confirmed and approved text
   * version `version`, in `locales`, with `scopes`. Written to the database directly; the story's
   * version and status, and so its tag, do not change.
   */
  const consent = async (
    storyId: string,
    version: number,
    options: { locales?: string[]; scopes?: string[] } = {},
  ) => {
    await database.db.execute(sql`
      UPDATE stories SET consent_ref = ${`release-${run}`}, both_consented_at = now(),
             consented_locales = ${`{${(options.locales ?? ['en']).join(',')}}`}::app_locale[],
             consent_scopes = ${`{${(options.scopes ?? ['text', 'photos']).join(',')}}`}::text[],
             approved_text_version = ${version}
       WHERE id = ${storyId}::uuid`);
    for (const [partnerNo, firstName] of [
      [1, 'Ada'],
      [2, 'Tunde'],
    ] as const) {
      await database.db.execute(sql`
        INSERT INTO story_consents (story_id, partner_no, first_name, email_enc, email_hash,
               confirmed_at, text_approved_version)
        VALUES (${storyId}::uuid, ${partnerNo}, ${firstName}, ${'sealed'}::bytea,
                sha256(${`partner-${partnerNo}-${run}`}::bytea), now(), ${version})
        ON CONFLICT (story_id, partner_no) WHERE story_id IS NOT NULL
        DO UPDATE SET text_approved_version = EXCLUDED.text_approved_version`);
    }
  };

  const newStory = async (extra: Json = {}) =>
    keep(
      'stories',
      await ok(
        await call(editor, 'POST', '/cms/stories', {
          slug: `story-${run}-${rows.length}`,
          locale: 'en',
          title: 'How we met',
          body_md: 'A walk in the park, then coffee.',
          city: `Lagos ${run}`,
          reason,
          ...extra,
        }),
        201,
      ),
    );

  // Stories ------------------------------------------------------------------------------------

  test(
    "a story: listed by city, read, its consents shown without email; it publishes only with the couple's consent and approved text",
    lockingSiteQueue('shared', async () => {
      const story = await newStory();
      const id = String(story.id);
      expect(story).toMatchObject({
        status: 'draft',
        consent_status: 'active',
        consent_ref: null,
        approved_text_version: null,
      });

      const listed = await ok(
        await call(editor, 'GET', `/cms/stories?city=Lagos%20${run}&limit=100`),
      );
      expect((listed.items as Json[]).map((item) => item.id)).toEqual([id]);
      const one = await call(editor, 'GET', `/cms/stories/${id}`);
      expect(one.headers.get('etag')).toBe(`"${String(story.etag)}"`);

      // The consent columns are the couple's: an editor cannot set them.
      const forged = await call(
        editor,
        'PATCH',
        `/cms/stories/${id}`,
        { consent_ref: 'mine', approved_text_version: 1, reason },
        String(story.etag),
      );
      expect(forged.status).toBe(422);

      // No consent yet: approved by another admin, it still does not publish (rule 8).
      const submitted = await ok(
        await call(editor, 'POST', `/cms/stories/${id}/submit`, { reason }, String(story.etag)),
      );
      let approved = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const refused = await call(
        reviewer,
        'POST',
        `/cms/stories/${id}/publish`,
        { reason },
        String(approved.etag),
      );
      expect(refused.status).toBe(422);
      expect(await fieldErrors(refused)).toEqual(['consent_status', 'approved_text_version']);

      await consent(id, 1);
      const consents = await ok(await call(editor, 'GET', `/cms/stories/${id}/consents`));
      expect(consents.items).toEqual([
        expect.objectContaining({ partner_no: 1, first_name: 'Ada', text_approved_version: 1 }),
        expect.objectContaining({ partner_no: 2, first_name: 'Tunde', text_approved_version: 1 }),
      ]);
      for (const item of consents.items as Json[]) {
        expect(Object.keys(item).sort()).toEqual([
          'confirmed_at',
          'created_at',
          'first_name',
          'id',
          'partner_no',
          'text_approved_version',
          'withdrawn_at',
        ]);
      }

      approved = await ok(await call(editor, 'GET', `/cms/stories/${id}`));
      const published = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/publish`,
          { reason },
          String(approved.etag),
        ),
      );
      expect(published).toMatchObject({
        status: 'published',
        live_revision_id: expect.any(String),
      });

      // Q2: a new text is not the text the couple approved.
      const edited = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/stories/${id}`,
          { body_md: 'A walk in the park, then dinner.', reason },
          String(published.etag),
        ),
      );
      expect(edited).toMatchObject({ status: 'draft', approved_text_version: null });
      const again = await ok(
        await call(editor, 'POST', `/cms/stories/${id}/submit`, { reason }, String(edited.etag)),
      );
      const againOk = await ok(
        await call(reviewer, 'POST', `/cms/stories/${id}/approve`, { reason }, String(again.etag)),
      );
      const stale = await call(
        reviewer,
        'POST',
        `/cms/stories/${id}/publish`,
        { reason },
        String(againOk.etag),
      );
      expect(stale.status).toBe(422);
      expect(await fieldErrors(stale)).toEqual(['approved_text_version']);
      expect(await auditOf(id)).toEqual([
        'cms.story.create',
        'cms.story.submit',
        'cms.story.approve',
        'cms.story.publish',
        'cms.story.update',
        'cms.story.submit',
        'cms.story.approve',
      ]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'Q1 a locale the couple did not agree to, Q3 a photo not theirs, and photos without their scope',
    lockingSiteQueue('shared', async () => {
      const own = await medium({});
      const drawn = await medium({ kind: 'illustration' });
      const pcm = await newStory({ locale: 'pcm', title: 'How we take meet', image_id: own });
      const id = String(pcm.id);
      await consent(id, 1, { locales: ['en'] });
      const submitted = await ok(
        await call(editor, 'POST', `/cms/stories/${id}/submit`, { reason }, String(pcm.etag)),
      );
      const approved = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const reviewed = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/native-review`,
          { reason },
          String(approved.etag),
        ),
      );
      expect(reviewed.native_reviewed_by).toBe(reviewer.adminId);
      const wrongLocale = await call(
        reviewer,
        'POST',
        `/cms/stories/${id}/publish`,
        { reason },
        String(reviewed.etag),
      );
      expect(wrongLocale.status).toBe(422);
      expect(await fieldErrors(wrongLocale)).toEqual(['consented_locales']);

      const en = await newStory({ image_id: drawn });
      await consent(String(en.id), 1);
      const enIn = await ok(
        await call(
          editor,
          'POST',
          `/cms/stories/${String(en.id)}/submit`,
          { reason },
          String(en.etag),
        ),
      );
      const enOk = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${String(en.id)}/approve`,
          { reason },
          String(enIn.etag),
        ),
      );
      const illustration = await call(
        reviewer,
        'POST',
        `/cms/stories/${String(en.id)}/publish`,
        { reason },
        String(enOk.etag),
      );
      expect(illustration.status).toBe(422);
      expect(await fieldErrors(illustration)).toEqual(['image_id']);

      // Photos the couple did not agree to show: refused on save, by field.
      const textOnly = await newStory();
      await consent(String(textOnly.id), 1, { scopes: ['text'] });
      const photos = await call(
        editor,
        'PATCH',
        `/cms/stories/${String(textOnly.id)}`,
        { photo_ids: [own], reason },
        String(textOnly.etag),
      );
      expect(photos.status).toBe(422);
      expect(await fieldErrors(photos)).toEqual(['photo_ids']);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'a withdrawal archives the story, its served snapshot included, once',
    lockingSiteQueue('shared', async () => {
      const story = await newStory();
      const id = String(story.id);
      await consent(id, 1);
      const submitted = await ok(
        await call(editor, 'POST', `/cms/stories/${id}/submit`, { reason }, String(story.etag)),
      );
      const approved = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const published = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/publish`,
          { reason },
          String(approved.etag),
        ),
      );
      // An edit starts a draft while the published snapshot keeps being served (B2).
      const draft = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/stories/${id}`,
          { tags: ['first-date'], reason },
          String(published.etag),
        ),
      );
      expect(draft).toMatchObject({
        status: 'draft',
        live_revision_id: published.live_revision_id,
      });

      const path = `/cms/stories/${id}/withdraw`;
      expect((await call(editor, 'POST', path, { reason })).status).toBe(428);
      expect((await call(editor, 'POST', path, { reason }, String(published.etag))).status).toBe(
        412,
      );
      const withdrawn = await ok(
        await call(editor, 'POST', `/cms/stories/${id}/withdraw`, { reason }, String(draft.etag)),
      );
      expect(withdrawn).toMatchObject({
        status: 'archived',
        consent_status: 'withdrawn',
        live_revision_id: null,
        withdrawn_at: expect.any(String),
      });
      expect(
        (
          await call(
            editor,
            'POST',
            `/cms/stories/${id}/withdraw`,
            { reason },
            String(withdrawn.etag),
          )
        ).status,
      ).toBe(409);
      const [queued] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM cms_publish_runs
       WHERE entity_type = 'stories' AND entity_id = ${id} AND trigger = 'unpublish'`);
      expect(queued!.n).toBe(1);
      expect((await auditOf(id)).slice(-2)).toEqual(['cms.story.update', 'cms.story.withdraw']);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // #851's holds (coordinator ruling, 23 Dec 2026): the couple's consent covers every locale of
  // their story, and their names show only with their first_names scope.
  test(
    'a withdrawal takes every locale of the story offline, each with its own revision, run and audit row',
    lockingSiteQueue('shared', async () => {
      const publish = async (story: Json, locales: string[]) => {
        const id = String(story.id);
        await consent(id, 1, { locales });
        const submitted = await ok(
          await call(editor, 'POST', `/cms/stories/${id}/submit`, { reason }, String(story.etag)),
        );
        let approved = await ok(
          await call(
            reviewer,
            'POST',
            `/cms/stories/${id}/approve`,
            { reason },
            String(submitted.etag),
          ),
        );
        if (story.locale === 'pcm') {
          approved = await ok(
            await call(
              reviewer,
              'POST',
              `/cms/stories/${id}/native-review`,
              { reason },
              String(approved.etag),
            ),
          );
        }
        return ok(
          await call(
            reviewer,
            'POST',
            `/cms/stories/${id}/publish`,
            { reason },
            String(approved.etag),
          ),
        );
      };
      const en = await newStory();
      const pcm = await newStory({ locale: 'pcm', title: 'How we take meet' });
      await database.db.execute(sql`
      UPDATE stories SET translation_group_id = ${crypto.randomUUID()}::uuid
       WHERE id = ${String(en.id)}::uuid`);
      await database.db.execute(sql`
      UPDATE stories SET translation_group_id =
             (SELECT translation_group_id FROM stories WHERE id = ${String(en.id)}::uuid)
       WHERE id = ${String(pcm.id)}::uuid`);
      const enLive = await publish(
        await ok(await call(editor, 'GET', `/cms/stories/${String(en.id)}`)),
        ['en', 'pcm'],
      );
      const pcmLive = await publish(
        await ok(await call(editor, 'GET', `/cms/stories/${String(pcm.id)}`)),
        ['en', 'pcm'],
      );
      expect([enLive.status, pcmLive.status]).toEqual(['published', 'published']);

      const withdrawn = await ok(
        await call(
          editor,
          'POST',
          `/cms/stories/${String(en.id)}/withdraw`,
          { reason },
          String(enLive.etag),
        ),
      );
      expect(withdrawn).toMatchObject({ status: 'archived', consent_status: 'withdrawn' });
      const rows = await database.db.execute<{
        id: string;
        status: string;
        consent: string;
        live: string | null;
      }>(sql`
      SELECT id::text AS id, status::text AS status, consent_status AS consent,
             live_revision_id::text AS live
        FROM stories WHERE id IN (${String(en.id)}::uuid, ${String(pcm.id)}::uuid) ORDER BY locale`);
      expect([...rows].map(({ status, consent, live }) => ({ status, consent, live }))).toEqual([
        { status: 'archived', consent: 'withdrawn', live: null },
        { status: 'archived', consent: 'withdrawn', live: null },
      ]);
      for (const story of [en, pcm]) {
        const id = String(story.id);
        const [run] = await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM cms_publish_runs
         WHERE entity_type = 'stories' AND entity_id = ${id} AND trigger = 'unpublish'`);
        const [revision] = await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM content_revisions
         WHERE entity_type = 'stories' AND entity_id = ${id} AND kind = 'unpublish'`);
        expect({
          id,
          runs: run!.n,
          revisions: revision!.n,
          audit: (await auditOf(id)).at(-1),
        }).toEqual({
          id,
          runs: 1,
          revisions: 1,
          audit: 'cms.story.withdraw',
        });
      }
      // The sibling's own withdrawal is now 409: the couple's consent is withdrawn already.
      const pcmNow = await ok(await call(editor, 'GET', `/cms/stories/${String(pcm.id)}`));
      expect(
        (
          await call(
            editor,
            'POST',
            `/cms/stories/${String(pcm.id)}/withdraw`,
            { reason },
            String(pcmNow.etag),
          )
        ).status,
      ).toBe(409);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    "the couple's names publish only with their first_names scope",
    lockingSiteQueue('shared', async () => {
      const story = await newStory({ couple_display_names: 'Ada and Tunde' });
      const id = String(story.id);
      await consent(id, 1, { scopes: ['text', 'photos'] });
      const submitted = await ok(
        await call(editor, 'POST', `/cms/stories/${id}/submit`, { reason }, String(story.etag)),
      );
      const approved = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const refused = await call(
        reviewer,
        'POST',
        `/cms/stories/${id}/publish`,
        { reason },
        String(approved.etag),
      );
      expect(refused.status).toBe(422);
      expect(await fieldErrors(refused)).toEqual(['couple_display_names']);
      await consent(id, 1, { scopes: ['text', 'photos', 'first_names'] });
      expect(
        (
          await call(
            reviewer,
            'POST',
            `/cms/stories/${id}/publish`,
            { reason },
            String(approved.etag),
          )
        ).status,
      ).toBe(200);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    "a story's other steps, revisions and a restore, which clears the couple's text approval",
    lockingSiteQueue('shared', async () => {
      const story = await newStory({ title: 'First title' });
      const id = String(story.id);
      const edited = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/stories/${id}`,
          { title: 'Second title', reason },
          String(story.etag),
        ),
      );
      await consent(id, 2);
      const history = (await ok(await call(editor, 'GET', `/cms/stories/${id}/revisions`)))
        .items as Json[];
      expect(history.map((r) => r.kind)).toEqual(['save', 'save']);
      const signed = await ok(await call(editor, 'GET', `/cms/stories/${id}`));
      expect(signed.approved_text_version).toBe(2);
      const restored = await ok(
        await call(
          editor,
          'POST',
          `/cms/stories/${id}/revisions/${String(history[1]!.id)}/restore`,
          { reason },
          String(signed.etag),
        ),
      );
      expect(edited.version).toBe(2);
      expect(restored).toMatchObject({
        title: 'First title',
        version: 3,
        approved_text_version: null,
      });

      const submitted = await ok(
        await call(editor, 'POST', `/cms/stories/${id}/submit`, { reason }, String(restored.etag)),
      );
      const approved = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const scheduled = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/schedule`,
          { publish_at: tomorrow(), reason },
          String(approved.etag),
        ),
      );
      expect(scheduled.status).toBe('scheduled');
      const returned = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${id}/return`,
          { reason },
          String(scheduled.etag),
        ),
      );
      expect(returned.status).toBe('draft');
      const archived = await ok(
        await call(editor, 'POST', `/cms/stories/${id}/archive`, { reason }, String(returned.etag)),
      );
      expect(archived.status).toBe('archived');

      // Unpublish, on a story that is live.
      const live = await newStory();
      await consent(String(live.id), 1);
      const liveIn = await ok(
        await call(
          editor,
          'POST',
          `/cms/stories/${String(live.id)}/submit`,
          { reason },
          String(live.etag),
        ),
      );
      const liveOk = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${String(live.id)}/approve`,
          { reason },
          String(liveIn.etag),
        ),
      );
      const livePub = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${String(live.id)}/publish`,
          { reason },
          String(liveOk.etag),
        ),
      );
      const off = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${String(live.id)}/unpublish`,
          { reason },
          String(livePub.etag),
        ),
      );
      expect(off).toMatchObject({ status: 'archived', live_revision_id: null });
      expect(await auditOf(id)).toEqual([
        'cms.story.create',
        'cms.story.update',
        'cms.story.restore',
        'cms.story.submit',
        'cms.story.approve',
        'cms.story.schedule',
        'cms.story.return',
        'cms.story.archive',
      ]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // Careers ------------------------------------------------------------------------------------

  const newJob = async (extra: Json = {}) =>
    keep(
      'careers_jobs',
      await ok(
        await call(editor, 'POST', '/cms/careers', {
          slug: `job-${run}-${rows.length}`,
          title: 'Backend engineer',
          team: `Platform ${run}`,
          location: 'Lagos',
          employment_type: 'full_time',
          description_md: 'Build the API.',
          hiring_manager_email: `hiring.${run}@example.com`,
          reason,
          ...extra,
        }),
        201,
      ),
    );

  test(
    'a job: listed by team, read; its salary and apply method checked on save; rule 12 and Q4',
    lockingSiteQueue('shared', async () => {
      const job = await newJob();
      const id = String(job.id);
      expect(job).toMatchObject({ status: 'draft', closes_at: null });
      expect(job).not.toHaveProperty('locale');
      const listed = await ok(
        await call(editor, 'GET', `/cms/careers?team=Platform%20${run}&limit=100`),
      );
      expect((listed.items as Json[]).map((item) => item.id)).toEqual([id]);
      expect((await ok(await call(editor, 'GET', `/cms/careers/${id}`))).id).toBe(id);

      const range = await call(
        editor,
        'PATCH',
        `/cms/careers/${id}`,
        { salary_min: 20, salary_max: 10, salary_currency: 'NGN', salary_period: 'month', reason },
        String(job.etag),
      );
      expect(range.status).toBe(422);
      expect(await fieldErrors(range)).toEqual(['salary_max']);
      const external = await call(
        editor,
        'PATCH',
        `/cms/careers/${id}`,
        { apply_method: 'external_url', reason },
        String(job.etag),
      );
      expect(external.status).toBe(422);
      expect(await fieldErrors(external)).toEqual(['external_url']);

      // No closing time, then one already passed: neither publishes (rule 12, Q4).
      const submitted = await ok(
        await call(editor, 'POST', `/cms/careers/${id}/submit`, { reason }, String(job.etag)),
      );
      const approved = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/careers/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const open = await call(
        reviewer,
        'POST',
        `/cms/careers/${id}/publish`,
        { reason },
        String(approved.etag),
      );
      expect(open.status).toBe(422);
      expect(await fieldErrors(open)).toEqual(['closes_at']);
      const closed = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/careers/${id}`,
          { closes_at: '2026-01-01T00:00:00Z', reason },
          String(approved.etag),
        ),
      );
      const closedIn = await ok(
        await call(editor, 'POST', `/cms/careers/${id}/submit`, { reason }, String(closed.etag)),
      );
      const closedOk = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/careers/${id}/approve`,
          { reason },
          String(closedIn.etag),
        ),
      );
      const late = await call(
        reviewer,
        'POST',
        `/cms/careers/${id}/publish`,
        { reason },
        String(closedOk.etag),
      );
      expect(late.status).toBe(422);
      expect((await json(late)).errors).toEqual([
        expect.objectContaining({
          path: 'closes_at',
          message: expect.stringContaining('job_closed'),
        }),
      ]);

      // Scheduled to publish after it closes: refused; before: scheduled.
      const back = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/careers/${id}/return`,
          { reason },
          String(closedOk.etag),
        ),
      );
      const closing = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/careers/${id}`,
          { closes_at: tomorrow(), reason },
          String(back.etag),
        ),
      );
      const closingIn = await ok(
        await call(editor, 'POST', `/cms/careers/${id}/submit`, { reason }, String(closing.etag)),
      );
      const closingOk = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/careers/${id}/approve`,
          { reason },
          String(closingIn.etag),
        ),
      );
      const afterClose = await call(
        reviewer,
        'POST',
        `/cms/careers/${id}/schedule`,
        { publish_at: inTwoDays(), reason },
        String(closingOk.etag),
      );
      expect(afterClose.status).toBe(422);
      expect(await fieldErrors(afterClose)).toEqual(['closes_at']);
      const scheduled = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/careers/${id}/schedule`,
          { publish_at: new Date(Date.now() + 3_600_000).toISOString(), reason },
          String(closingOk.etag),
        ),
      );
      expect(scheduled.status).toBe('scheduled');

      // A job has no locale: no native-review route.
      expect(
        (
          await call(
            reviewer,
            'POST',
            `/cms/careers/${id}/native-review`,
            { reason },
            String(scheduled.etag),
          )
        ).status,
      ).toBe(404);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'a job publishes before it closes, unpublishes and archives; a revision restores',
    lockingSiteQueue('shared', async () => {
      const job = await newJob({ closes_at: inTwoDays() });
      const id = String(job.id);
      const submitted = await ok(
        await call(editor, 'POST', `/cms/careers/${id}/submit`, { reason }, String(job.etag)),
      );
      const approved = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/careers/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const published = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/careers/${id}/publish`,
          { reason },
          String(approved.etag),
        ),
      );
      expect(published.status).toBe('published');
      const off = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/careers/${id}/unpublish`,
          { reason },
          String(published.etag),
        ),
      );
      expect(off.status).toBe('archived');

      const other = await newJob({ title: 'First title' });
      const otherId = String(other.id);
      const renamed = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/careers/${otherId}`,
          { title: 'Second title', reason },
          String(other.etag),
        ),
      );
      const history = (await ok(await call(editor, 'GET', `/cms/careers/${otherId}/revisions`)))
        .items as Json[];
      expect(history).toHaveLength(2);
      const restored = await ok(
        await call(
          editor,
          'POST',
          `/cms/careers/${otherId}/revisions/${String(history[1]!.id)}/restore`,
          { reason },
          String(renamed.etag),
        ),
      );
      expect(restored).toMatchObject({ title: 'First title', version: 3, status: 'draft' });
      const archived = await ok(
        await call(
          editor,
          'POST',
          `/cms/careers/${otherId}/archive`,
          { reason },
          String(restored.etag),
        ),
      );
      expect(archived.status).toBe('archived');
      expect(await auditOf(otherId)).toEqual([
        'cms.job.create',
        'cms.job.update',
        'cms.job.restore',
        'cms.job.archive',
      ]);
      // The hiring manager's address is never written to the audit log as it is.
      const [create] = await database.db.execute<{ after: Json }>(sql`
      SELECT after FROM admin_audit_log WHERE target_id = ${otherId} AND action = 'cms.job.create'`);
      expect(JSON.stringify(create!.after)).not.toContain(`hiring.${run}@example.com`);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // Investor documents -------------------------------------------------------------------------

  const newDocument = async (extra: Json = {}) =>
    keep(
      'investor_documents',
      await ok(
        await call(editor, 'POST', '/cms/investors', {
          kind: 'financials',
          visibility: 'public',
          title: `Q4 figures ${run}`,
          reason,
          ...extra,
        }),
        201,
      ),
    );

  test(
    'rule 17 (Q5): figures publish only after a finance sign-off, which any edit clears',
    lockingSiteQueue('shared', async () => {
      const doc = await newDocument();
      const id = String(doc.id);
      expect(doc).toMatchObject({ finance_signoff_by: null });
      expect(doc).not.toHaveProperty('locale');
      const listed = await ok(
        await call(editor, 'GET', '/cms/investors?kind=financials&limit=100'),
      );
      expect((listed.items as Json[]).some((item) => item.id === id)).toBe(true);
      expect((await ok(await call(editor, 'GET', `/cms/investors/${id}`))).id).toBe(id);

      const submitted = await ok(
        await call(editor, 'POST', `/cms/investors/${id}/submit`, { reason }, String(doc.etag)),
      );
      const approved = await ok(
        await call(
          legal,
          'POST',
          `/cms/investors/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const unsigned = await call(
        legal,
        'POST',
        `/cms/investors/${id}/publish`,
        { reason },
        String(approved.etag),
      );
      expect(unsigned.status).toBe(422);
      expect(await fieldErrors(unsigned)).toEqual(['finance_signoff_by']);

      // Only content.finance_signoff signs off; the version and status do not change.
      const path = `/cms/investors/${id}/finance-signoff`;
      expect((await call(legal, 'POST', path, { reason }, String(approved.etag))).status).toBe(403);
      expect((await call(finance, 'POST', path, { reason })).status).toBe(428);
      expect((await call(finance, 'POST', path, { reason }, String(doc.etag))).status).toBe(412);
      const signed = await ok(
        await call(
          finance,
          'POST',
          `/cms/investors/${id}/finance-signoff`,
          { reason },
          String(approved.etag),
        ),
      );
      expect(signed).toMatchObject({
        finance_signoff_by: finance.adminId,
        version: approved.version,
        etag: approved.etag,
      });
      // The finance signer cannot read the CMS: content.manage is not theirs.
      expect((await call(finance, 'GET', `/cms/investors/${id}`)).status).toBe(403);

      const published = await ok(
        await call(legal, 'POST', `/cms/investors/${id}/publish`, { reason }, String(signed.etag)),
      );
      expect(published.status).toBe('published');

      // Any edit clears it: the new version's figures are not signed off.
      const edited = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/investors/${id}`,
          { summary: 'Revised.', reason },
          String(published.etag),
        ),
      );
      expect(edited).toMatchObject({ status: 'draft', finance_signoff_by: null });
      expect(await auditOf(id)).toEqual([
        'cms.investor_document.create',
        'cms.investor_document.submit',
        'cms.investor_document.approve',
        'cms.investor_document.finance_signoff',
        'cms.investor_document.publish',
        'cms.investor_document.update',
      ]);

      // A kind without figures takes no sign-off.
      const update = await newDocument({ kind: 'update', slug: `update-${run}` });
      expect(
        (
          await call(
            finance,
            'POST',
            `/cms/investors/${String(update.id)}/finance-signoff`,
            { reason },
            String(update.etag),
          )
        ).status,
      ).toBe(409);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'rule 17 (Q6): a gated document publishes only with internal-only media; its other steps',
    lockingSiteQueue('shared', async () => {
      const publicFile = await medium({ kind: 'document', consent: false });
      const internalFile = await medium({ kind: 'document', consent: false, internalOnly: true });
      const doc = await newDocument({ kind: 'faq', visibility: 'gated', file_id: publicFile });
      const id = String(doc.id);
      const submitted = await ok(
        await call(editor, 'POST', `/cms/investors/${id}/submit`, { reason }, String(doc.etag)),
      );
      const approved = await ok(
        await call(
          legal,
          'POST',
          `/cms/investors/${id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const exposed = await call(
        legal,
        'POST',
        `/cms/investors/${id}/publish`,
        { reason },
        String(approved.etag),
      );
      expect(exposed.status).toBe(422);
      expect(await fieldErrors(exposed)).toEqual(['file_id']);

      const fixed = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/investors/${id}`,
          { file_id: internalFile, reason },
          String(approved.etag),
        ),
      );
      const history = (await ok(await call(editor, 'GET', `/cms/investors/${id}/revisions`)))
        .items as Json[];
      expect(history.map((r) => r.kind)).toEqual(['save', 'approve', 'submit', 'save']);
      const fixedIn = await ok(
        await call(editor, 'POST', `/cms/investors/${id}/submit`, { reason }, String(fixed.etag)),
      );
      const fixedOk = await ok(
        await call(legal, 'POST', `/cms/investors/${id}/approve`, { reason }, String(fixedIn.etag)),
      );
      const scheduled = await ok(
        await call(
          legal,
          'POST',
          `/cms/investors/${id}/schedule`,
          { publish_at: tomorrow(), reason },
          String(fixedOk.etag),
        ),
      );
      const returned = await ok(
        await call(
          legal,
          'POST',
          `/cms/investors/${id}/return`,
          { reason },
          String(scheduled.etag),
        ),
      );
      const resubmitted = await ok(
        await call(
          editor,
          'POST',
          `/cms/investors/${id}/submit`,
          { reason },
          String(returned.etag),
        ),
      );
      const reapproved = await ok(
        await call(
          legal,
          'POST',
          `/cms/investors/${id}/approve`,
          { reason },
          String(resubmitted.etag),
        ),
      );
      const published = await ok(
        await call(
          legal,
          'POST',
          `/cms/investors/${id}/publish`,
          { reason },
          String(reapproved.etag),
        ),
      );
      expect(published.status).toBe('published');
      const off = await ok(
        await call(
          legal,
          'POST',
          `/cms/investors/${id}/unpublish`,
          { reason },
          String(published.etag),
        ),
      );
      expect(off.status).toBe('archived');

      // A restore is an edit: a signed-off deck loses its sign-off when an older version comes back.
      const deck = await newDocument({ kind: 'deck', title: 'Deck one' });
      const deckId = String(deck.id);
      const deckTwo = await ok(
        await call(
          editor,
          'PATCH',
          `/cms/investors/${deckId}`,
          { title: 'Deck two', reason },
          String(deck.etag),
        ),
      );
      const deckSigned = await ok(
        await call(
          finance,
          'POST',
          `/cms/investors/${deckId}/finance-signoff`,
          { reason },
          String(deckTwo.etag),
        ),
      );
      const deckHistory = (
        await ok(await call(editor, 'GET', `/cms/investors/${deckId}/revisions`))
      ).items as Json[];
      const deckRestored = await ok(
        await call(
          editor,
          'POST',
          `/cms/investors/${deckId}/revisions/${String(deckHistory[1]!.id)}/restore`,
          { reason },
          String(deckSigned.etag),
        ),
      );
      expect(deckRestored).toMatchObject({ title: 'Deck one', finance_signoff_by: null });
      const deckArchived = await ok(
        await call(
          editor,
          'POST',
          `/cms/investors/${deckId}/archive`,
          { reason },
          String(deckRestored.etag),
        ),
      );
      expect(deckArchived.status).toBe('archived');
      expect(
        (
          await call(
            finance,
            'POST',
            `/cms/investors/${deckId}/finance-signoff`,
            { reason },
            String(deckArchived.etag),
          )
        ).status,
      ).toBe(409);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('403 without content.manage; the finance signer cannot edit', async () => {
    expect((await call(finance, 'GET', '/cms/stories')).status).toBe(403);
    expect((await call(finance, 'GET', '/cms/careers')).status).toBe(403);
    expect(
      (await call(finance, 'POST', '/cms/investors', { kind: 'deck', title: 'No', reason })).status,
    ).toBe(403);
    const story = await newStory();
    expect((await call(finance, 'GET', `/cms/stories/${String(story.id)}/consents`)).status).toBe(
      403,
    );
  });
});

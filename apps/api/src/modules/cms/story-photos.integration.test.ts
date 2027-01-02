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
import { createHash } from 'node:crypto';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { testAppDeps } from '../../platform/observability/test-support';
import type { ObjectRef, ObjectStorage } from '../../platform/storage';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createCmsStoryPhotoService, postgresCmsStore } from './index';

// P-1187 (TRX-961; GAP-MOD15-39; coordinator rulings of 28 Dec 2026) on PostgreSQL through the
// admin app: a story share's photos (P-1179's `story_photo` uploads on the share's
// `contact_submissions` row) promoted into the story with the third-parties tick, idempotent per
// upload, one audit row; each refusal (no tick, an upload not clean, not a JPEG, not a story photo,
// of another story's share, a partner withdrawn, a legal hold, a story without the photos scope);
// 403 without content.manage; If-Match; the copies deleted when the transaction fails; removal
// before publish only; PATCH and publish refusing any photo not promoted for the story (rule b);
// and publish waiting for cms.media.process (rule i), then taking the couple's release (rule c).
// The object store is in memory; the consent flow is set up in the database as API-09 leaves it.

const url = process.env.ADMIN_DATABASE_URL;
type Json = Record<string, unknown>;
interface Who {
  adminId: string;
  cookie: string;
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 0x43, 0, 1, 2, 3, 0xff, 0xd9]);
const hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** An in-memory object store with the port's semantics; `failCopy` makes a copy from a key fail. */
const memoryStorage = () => {
  const objects = new Map<string, Uint8Array>();
  const name = (ref: ObjectRef) => `${ref.bucket}/${ref.key}`;
  const failCopy = new Set<string>();
  /** P-1394: deletes of these keys fail. */
  const failDelete = new Set<string>();
  const deleted: string[] = [];
  /** P-1394: run inside each copy and delete, to see what is open then or to change things. */
  const hooks: { onCall?: () => Promise<void> } = {};
  const storage = {
    copy: async (from: ObjectRef, to: ObjectRef) => {
      if (hooks.onCall) await hooks.onCall();
      if (failCopy.has(from.key)) throw new ProblemError('dependency_unavailable');
      const found = objects.get(name(from));
      if (!found) throw new ProblemError('not_found');
      objects.set(name(to), found);
    },
    delete: async (ref: ObjectRef) => {
      if (hooks.onCall) await hooks.onCall();
      if (failDelete.has(ref.key)) throw new ProblemError('dependency_unavailable');
      deleted.push(name(ref));
      objects.delete(name(ref));
    },
  } as unknown as ObjectStorage;
  return { storage, objects, failCopy, failDelete, deleted, hooks };
};

describe.skipIf(!url)('P-1187: a story share’s photos promoted into its story', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let editor: Who;
  let reviewer: Who;
  let viewer: Who;
  const store = memoryStorage();
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const stories: string[] = [];
  const submissions: string[] = [];
  const uploads: string[] = [];
  const mediaIds: string[] = [];
  const BASE = ['content.manage', 'content.review', 'content.publish'];
  const reason = 'checked the share photos for third parties';
  const release = `release-${run}`;

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_story_photos_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'P-1187 story photo test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `p1187.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Editor',
          displayName: `P1187 ${label}`,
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
    viewer = await makeAdmin('viewer', ['content.review']);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        cms: {
          store: postgresCmsStore(database),
          storyPhotos: createCmsStoryPhotoService({
            database,
            storage: store.storage,
            logger: base.logger,
          }),
        },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const uuids = (list: string[]) => sql`${`{${list.join(',')}}`}::uuid[]`;
          await tx.execute(
            sql`DELETE FROM cms_publish_runs WHERE entity_id = ANY(${`{${stories.join(',')}}`}::text[])`,
          );
          await tx.execute(sql`
            DELETE FROM media_library
             WHERE id = ANY(${uuids(mediaIds)}) OR source_story_id = ANY(${uuids(stories)})`);
          await tx.execute(
            sql`DELETE FROM story_consents WHERE submission_id = ANY(${uuids(submissions)})`,
          );
          await tx.execute(sql`DELETE FROM stories WHERE id = ANY(${uuids(stories)})`);
          await tx.execute(sql`DELETE FROM web_uploads WHERE id = ANY(${uuids(uploads)})`);
          await tx.execute(
            sql`DELETE FROM legal_holds WHERE scope_id = ANY(${uuids(submissions)})`,
          );
          await tx.execute(
            sql`DELETE FROM contact_submissions WHERE id = ANY(${uuids(submissions)})`,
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
  /** The body of a 200 or 201, else the test fails with the problem it got. */
  const ok = async (res: Response, status = 200) => {
    const body = await json(res);
    expect({ status: res.status, body }).toEqual({ status, body: expect.anything() });
    return body;
  };
  /** A 422's errors as `path:reason` (the reason is the message's `[...]`). */
  const refusals = async (res: Response) => {
    expect(res.status).toBe(422);
    return ((await json(res)).errors as { path: string; message: string }[]).map(
      (e) => `${e.path}:${/\[([a-z_]+)\]$/.exec(e.message)?.[1] ?? e.message}`,
    );
  };
  const audits = async (storyId: string, action: string) =>
    (await database.db.execute(sql`
      SELECT action, before, after FROM admin_audit_log
       WHERE target_id = ${storyId} AND action = ${action} ORDER BY id`)) as unknown as {
      action: string;
      before: Json | null;
      after: Json | null;
    }[];
  const etagOf = async (id: string) =>
    String((await ok(await call(editor, 'GET', `/cms/stories/${id}`))).etag);
  const promotedFrom = async (uploadIds: string[]) =>
    (await database.db.execute(sql`
      SELECT id::text AS id FROM media_library
       WHERE source_upload_id = ANY(${`{${uploadIds.join(',')}}`}::uuid[])`)) as unknown as {
      id: string;
    }[];

  /**
   * A draft story with the couple's consent as API-09 leaves it: the release, both confirmed, text
   * version 1 approved, `scopes`.
   */
  const newStory = async (scopes = ['text', 'photos']) => {
    const story = await ok(
      await call(editor, 'POST', '/cms/stories', {
        slug: `p1187-${run}-${stories.length}`,
        locale: 'en',
        title: 'How we met',
        body_md: 'A walk in the park, then coffee.',
        reason,
      }),
      201,
    );
    const id = String(story.id);
    stories.push(id);
    await database.db.execute(sql`
      UPDATE stories SET consent_ref = ${release}, both_consented_at = now(),
             consented_locales = '{en}', approved_text_version = 1,
             consent_scopes = ${`{${scopes.join(',')}}`}::text[]
       WHERE id = ${id}::uuid`);
    return { id, etag: String(story.etag) };
  };

  /** A story share (P-0913): its submission and both partners' consents, linked to no story. */
  const share = async (options: { withdrawn?: boolean } = {}) => {
    const [row] = (await database.db.execute(sql`
      INSERT INTO contact_submissions (kind, name, email, message)
      VALUES ('story', 'Synthetic', ${`p1187-${crypto.randomUUID()}@example.invalid`}, 'Our story')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    const id = row!.id;
    submissions.push(id);
    for (const partnerNo of [1, 2]) {
      await database.db.execute(sql`
        INSERT INTO story_consents (submission_id, partner_no, first_name, email_hash,
                                    confirmed_at, text_approved_version, withdrawn_at)
        VALUES (${id}::uuid, ${partnerNo}, ${partnerNo === 1 ? 'Ada' : 'Tunde'},
                sha256(${`${id}-${partnerNo}`}::bytea), now() - interval '1 hour', 1,
                ${options.withdrawn && partnerNo === 2 ? sql`now()` : sql`NULL`})`);
    }
    return id;
  };

  /** A share photo as P-1179 leaves it: clean, stripped, attached, its JPEG in quarantine. */
  const photo = async (
    submission: string | null,
    over: { purpose?: string; mime?: string; scan?: string; stripped?: boolean } = {},
  ) => {
    const key = `web/story_photo/${crypto.randomUUID()}`;
    const scan = over.scan ?? 'clean';
    const [row] = (await database.db.execute(sql`
      INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, sha256, scan_status,
                               exif_stripped, upload_url_expires_at, scanned_at,
                               attached_to_type, attached_to_id)
      VALUES (${over.purpose ?? 'story_photo'}, ${key}, ${over.mime ?? 'image/jpeg'},
              ${JPEG.length}, decode(${hex(JPEG)}, 'hex'), ${scan}, ${over.stripped ?? true},
              now() + interval '10 minutes', ${scan === 'pending' ? null : new Date().toISOString()}::timestamptz,
              ${submission ? 'contact_submissions' : null}, ${submission}::uuid)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    uploads.push(row!.id);
    store.objects.set(`quarantine/${key}`, JPEG);
    return row!.id;
  };

  const promote = (
    storyId: string,
    etag: string | undefined,
    uploadIds: string[],
    over: Json = {},
    who: Who = editor,
  ) =>
    call(
      who,
      'POST',
      `/cms/stories/${storyId}/photos`,
      {
        upload_ids: uploadIds,
        third_parties_checked: true,
        alt_text_key: 'alt.story.photo',
        reason,
        ...over,
      },
      etag,
    );

  test(
    'promote: 1 to 3 photos become library items in photo_ids, one audit row; a repeat answers the same items and writes nothing; publish waits for processing, then takes the release',
    lockingSiteQueue('shared', async () => {
      const story = await newStory();
      const submission = await share();
      const [a, b, c, d] = [
        await photo(submission),
        await photo(submission),
        await photo(submission),
        await photo(submission),
      ];

      const res = await promote(story.id, story.etag, [a!, b!]);
      const body = await ok(res);
      const promoted = body.story as Json;
      const items = body.items as Json[];
      expect(res.headers.get('etag')).toBe(`"${String(promoted.etag)}"`);
      expect(items.map((i) => i.id)).toEqual(promoted.photo_ids as string[]);
      expect(items).toHaveLength(2);
      for (const item of items) {
        expect(item).toMatchObject({
          kind: 'image',
          mime_type: 'image/jpeg',
          bytes: JPEG.length,
          status: 'ready',
          processed_at: null,
          alt_text_key: 'alt.story.photo',
          decorative: false,
          licence: 'model_release',
          licence_ref: release,
          consent_ref: release,
          model_release_ref: release,
          is_real_member_or_model: true,
          archived_at: null,
        });
        // Never the key or the hash.
        expect(Object.keys(item)).not.toContain('storage_key');
        expect(Object.keys(item)).not.toContain('sha256');
      }
      mediaIds.push(...items.map((i) => String(i.id)));
      const found = (await database.db.execute(sql`
      SELECT id::text AS id, storage_key, sha256, source_upload_id::text AS upload,
             source_story_id::text AS story
        FROM media_library WHERE id = ANY(${`{${items.map((i) => String(i.id)).join(',')}}`}::uuid[])`)) as unknown as Json[];
      const rows = items.map((item) => found.find((row) => row.id === item.id)!);
      expect(rows).toEqual([
        {
          id: items[0]!.id,
          storage_key: `cms/${String(items[0]!.id)}/story-photo-1.jpg`,
          sha256: hex(JPEG),
          upload: a,
          story: story.id,
        },
        {
          id: items[1]!.id,
          storage_key: `cms/${String(items[1]!.id)}/story-photo-2.jpg`,
          sha256: hex(JPEG),
          upload: b,
          story: story.id,
        },
      ]);
      // Copied server-side within quarantine; the raw uploads stay on the share.
      for (const row of rows)
        expect(store.objects.get(`quarantine/${String(row.storage_key)}`)).toEqual(JPEG);
      expect((await promotedFrom([a!, b!])).length).toBe(2);
      // Rule a: the share's consents now belong to the story.
      const linked = (await database.db.execute(sql`
      SELECT story_id::text AS story_id FROM story_consents
       WHERE submission_id = ${submission}::uuid`)) as unknown as { story_id: string }[];
      expect(linked.map((r) => r.story_id)).toEqual([story.id, story.id]);
      const rowsOfAudit = await audits(story.id, 'cms.story.photos_promote');
      expect(rowsOfAudit).toHaveLength(1);
      expect(rowsOfAudit[0]!.after).toEqual({
        upload_ids: [a, b],
        media_ids: items.map((i) => i.id),
        third_parties_checked: true,
        check: 'GAP-MOD15-39',
      });

      // A repeat: the same items, no new row, no new audit, the story unchanged.
      const again = await ok(await promote(story.id, String(promoted.etag), [a!]));
      expect((again.items as Json[]).map((i) => i.id)).toEqual([items[0]!.id]);
      expect((again.story as Json).etag).toBe(promoted.etag);
      expect(await audits(story.id, 'cms.story.photos_promote')).toHaveLength(1);
      expect((await promotedFrom([a!])).length).toBe(1);

      // One already promoted and one new: the new one appended; a fourth is too many.
      const third = await ok(await promote(story.id, String(promoted.etag), [a!, c!]));
      const thirdStory = third.story as Json;
      expect(thirdStory.photo_ids).toEqual([
        items[0]!.id,
        items[1]!.id,
        (third.items as Json[])[1]!.id,
      ]);
      mediaIds.push(String((third.items as Json[])[1]!.id));
      expect(await audits(story.id, 'cms.story.photos_promote')).toHaveLength(2);
      expect(await refusals(await promote(story.id, String(thirdStory.etag), [d!]))).toEqual([
        'upload_ids:too_many_photos',
      ]);
      expect(await promotedFrom([d!])).toEqual([]);

      // Rule i: publish is blocked until cms.media.process renders them.
      const submitted = await ok(
        await call(
          editor,
          'POST',
          `/cms/stories/${story.id}/submit`,
          { reason },
          String(thirdStory.etag),
        ),
      );
      const approved = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${story.id}/approve`,
          { reason },
          String(submitted.etag),
        ),
      );
      const blocked = await call(
        reviewer,
        'POST',
        `/cms/stories/${story.id}/publish`,
        { reason },
        String(approved.etag),
      );
      expect(await refusals(blocked)).toEqual([
        'photo_ids.0:media_unprocessed',
        'photo_ids.1:media_unprocessed',
        'photo_ids.2:media_unprocessed',
      ]);
      // Processed: the couple's release passes rule 8 (rule c), and it publishes.
      await database.db.execute(sql`
      UPDATE media_library SET processed_at = now()
       WHERE source_story_id = ${story.id}::uuid`);
      const published = await ok(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${story.id}/publish`,
          { reason },
          String(approved.etag),
        ),
      );
      expect(published.status).toBe('published');

      // Rule f: after publish a photo stays.
      const removed = await call(
        editor,
        'DELETE',
        `/cms/stories/${story.id}/photos/${String(items[0]!.id)}`,
        { reason },
        String(published.etag),
      );
      expect(removed.status).toBe(409);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('GAP-MOD15-39: without the third-parties tick it is 422 and nothing is read or written', async () => {
    const story = await newStory();
    const submission = await share();
    const a = await photo(submission);
    expect(
      await refusals(await promote(story.id, story.etag, [a], { third_parties_checked: false })),
    ).toEqual(['third_parties_checked:third_parties_unchecked']);
    const absent = await call(
      editor,
      'POST',
      `/cms/stories/${story.id}/photos`,
      { upload_ids: [a], alt_text_key: 'alt.story.photo', reason },
      story.etag,
    );
    expect(absent.status).toBe(422);
    expect(await promotedFrom([a])).toEqual([]);
    expect(await audits(story.id, 'cms.story.photos_promote')).toEqual([]);
  });

  test('each upload is refused on its path: not clean, not stripped, not a JPEG, not a story photo, unknown; nothing written', async () => {
    const story = await newStory();
    const submission = await share();
    const pending = await photo(submission, { scan: 'pending' });
    const unstripped = await photo(submission, { stripped: false });
    const png = await photo(submission, { mime: 'image/png' });
    const attachment = await photo(submission, { purpose: 'contact_attachment' });
    const unknown = crypto.randomUUID();
    expect(await refusals(await promote(story.id, story.etag, [pending, unstripped, png]))).toEqual(
      [
        'upload_ids.0:upload_not_clean',
        'upload_ids.1:upload_not_stripped',
        'upload_ids.2:upload_not_jpeg',
      ],
    );
    expect(await refusals(await promote(story.id, story.etag, [attachment, unknown]))).toEqual([
      'upload_ids.0:upload_purpose',
      'upload_ids.1:upload_unknown',
    ]);
    expect(await promotedFrom([pending, unstripped, png, attachment])).toEqual([]);
    expect(await etagOf(story.id)).toBe(story.etag);
  });

  test('a share another story was promoted from, an unattached photo, a withdrawn partner or a legal hold is refused; so is a story without the photos scope', async () => {
    const first = await newStory();
    const second = await newStory();
    const submission = await share();
    const [a, b] = [await photo(submission), await photo(submission)];
    const firstDone = await ok(await promote(first.id, first.etag, [a]));
    mediaIds.push(...(firstDone.items as Json[]).map((i) => String(i.id)));
    // The share belongs to the first story now: the second cannot use its other photo.
    expect(await refusals(await promote(second.id, second.etag, [b]))).toEqual([
      'upload_ids.0:upload_other_story',
    ]);
    // Nor can the first story take a photo of another share.
    const other = await share();
    const c = await photo(other);
    expect(
      await refusals(await promote(first.id, String((firstDone.story as Json).etag), [c])),
    ).toEqual(['upload_ids.0:upload_other_story']);
    // An upload attached to no share.
    expect(await refusals(await promote(second.id, second.etag, [await photo(null)]))).toEqual([
      'upload_ids.0:upload_other_story',
    ]);

    const withdrawnShare = await share({ withdrawn: true });
    const w = await photo(withdrawnShare);
    expect(await refusals(await promote(second.id, second.etag, [w]))).toEqual([
      'upload_ids.0:upload_consent_withdrawn',
    ]);

    const heldShare = await share();
    const h = await photo(heldShare);
    await database.db.execute(sql`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
      VALUES ('contact_submission', ${heldShare}::uuid, 'Synthetic hold for P-1187',
              ${editor.adminId}::uuid, now() + interval '30 days', 'pending_approval')`);
    expect(await refusals(await promote(second.id, second.etag, [h]))).toEqual([
      'upload_ids.0:upload_held',
    ]);

    const textOnly = await newStory(['text']);
    const free = await share();
    const f = await photo(free);
    expect(await refusals(await promote(textOnly.id, textOnly.etag, [f]))).toEqual([
      'consent_scopes:photo_scope',
    ]);
    expect(await promotedFrom([b, c, w, h, f])).toEqual([]);
    // Nothing was linked by a refusal.
    const links = (await database.db.execute(sql`
      SELECT count(*)::int AS n FROM story_consents
       WHERE submission_id = ANY(${`{${[other, withdrawnShare, heldShare, free].join(',')}}`}::uuid[])
         AND story_id IS NOT NULL`)) as unknown as { n: number }[];
    expect(links[0]!.n).toBe(0);
  });

  test('403 without content.manage; 428 without If-Match; 412 on a stale ETag', async () => {
    const story = await newStory();
    const submission = await share();
    const a = await photo(submission);
    expect((await promote(story.id, story.etag, [a], {}, viewer)).status).toBe(403);
    expect((await promote(story.id, undefined, [a])).status).toBe(428);
    expect((await promote(story.id, '99-draft', [a])).status).toBe(412);
    expect(
      (
        await call(
          viewer,
          'DELETE',
          `/cms/stories/${story.id}/photos/${crypto.randomUUID()}`,
          { reason },
          story.etag,
        )
      ).status,
    ).toBe(403);
    expect(await promotedFrom([a])).toEqual([]);
  });

  test('a failed promotion deletes the objects it copied, and writes nothing', async () => {
    const story = await newStory();
    const submission = await share();
    const [a, b] = [await photo(submission), await photo(submission)];
    const [keyB] = (await database.db.execute(sql`
      SELECT storage_key FROM web_uploads WHERE id = ${b}::uuid`)) as unknown as {
      storage_key: string;
    }[];
    store.failCopy.add(keyB!.storage_key);
    const before = new Set(store.objects.keys());
    const res = await promote(story.id, story.etag, [a, b]);
    store.failCopy.delete(keyB!.storage_key);
    expect(res.status).toBe(503);
    // The first copy was made, then deleted again.
    const copied = store.deleted.filter((k) => /^quarantine\/cms\/.+\/story-photo-1\.jpg$/.test(k));
    expect(copied.length).toBeGreaterThan(0);
    expect([...store.objects.keys()].filter((k) => !before.has(k))).toEqual([]);
    expect(await promotedFrom([a, b])).toEqual([]);
    expect(await etagOf(story.id)).toBe(story.etag);
    const linked = (await database.db.execute(sql`
      SELECT count(*)::int AS n FROM story_consents
       WHERE submission_id = ${submission}::uuid AND story_id IS NOT NULL`)) as unknown as {
      n: number;
    }[];
    expect(linked[0]!.n).toBe(0);
    expect(await audits(story.id, 'cms.story.photos_promote')).toEqual([]);
    // Storage back: the same request succeeds.
    const done = await ok(await promote(story.id, story.etag, [a, b]));
    mediaIds.push(...(done.items as Json[]).map((i) => String(i.id)));
  });

  test('rule f: before publish a promoted photo is removed (item and files deleted, audited) and its upload can be promoted again; another story’s photo is 404', async () => {
    const story = await newStory();
    const submission = await share();
    const [a, b] = [await photo(submission), await photo(submission)];
    const done = await ok(await promote(story.id, story.etag, [a, b]));
    const [first, second] = (done.items as Json[]).map((i) => String(i.id));
    mediaIds.push(first!, second!);
    const [stored] = (await database.db.execute(sql`
      SELECT storage_key FROM media_library WHERE id = ${first}::uuid`)) as unknown as {
      storage_key: string;
    }[];
    await database.db.execute(sql`
      UPDATE media_library
         SET processed_at = now(),
             renditions = ${JSON.stringify([{ key: `cms/${first}/w640.webp`, mime: 'image/webp', bytes: 3 }])}::jsonb
       WHERE id = ${first}::uuid`);
    store.objects.set(`variants/cms/${first}/w640.webp`, JPEG);

    expect(
      (
        await call(
          editor,
          'DELETE',
          `/cms/stories/${story.id}/photos/${crypto.randomUUID()}`,
          { reason },
          String((done.story as Json).etag),
        )
      ).status,
    ).toBe(404);
    const removed = await ok(
      await call(
        editor,
        'DELETE',
        `/cms/stories/${story.id}/photos/${first}`,
        { reason },
        String((done.story as Json).etag),
      ),
    );
    expect(removed.photo_ids).toEqual([second]);
    expect(await promotedFrom([a])).toEqual([]);
    expect(store.objects.has(`quarantine/${stored!.storage_key}`)).toBe(false);
    expect(store.objects.has(`variants/cms/${first}/w640.webp`)).toBe(false);
    // P-1394: both objects went after the commit, so none is left for the worker's retry.
    expect(await listedDeletions(first!)).toEqual([]);
    const rows = await audits(story.id, 'cms.story.photos_unpromote');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.after).toMatchObject({ photo_ids: [second], upload_id: a });

    // The share's upload is still there: promoted again, as a new item.
    const again = await ok(await promote(story.id, String(removed.etag), [a]));
    const fresh = String((again.items as Json[])[0]!.id);
    mediaIds.push(fresh);
    expect(fresh).not.toBe(first);
    expect((again.story as Json).photo_ids).toEqual([second, fresh]);
  });

  /** P-1394: the objects of library item `id` listed for the worker's retry, by bucket. */
  const listedDeletions = async (id: string) =>
    (
      (await database.db.execute(sql`
        SELECT bucket, attempts FROM media_object_deletions
         WHERE storage_key LIKE ${`cms/${id}/%`} ORDER BY bucket`)) as unknown as {
        bucket: string;
        attempts: number;
      }[]
    ).map((row) => ({ ...row }));
  /** How many admin-login sessions are inside a transaction now (this one excepted). */
  const openAdminTx = async () => {
    const [row] = (await database.db.execute(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND usename = current_user
         AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`)) as unknown as { n: number }[];
    return row!.n;
  };

  test('P-1394: the copies run with no transaction open; a story changed while they run is refused, the copies discarded, nothing written', async () => {
    const story = await newStory();
    const submission = await share();
    const [a, b] = [await photo(submission), await photo(submission)];
    const open: number[] = [];
    store.hooks.onCall = async () => {
      open.push(await openAdminTx());
    };
    try {
      const done = await ok(await promote(story.id, story.etag, [a]));
      mediaIds.push(...(done.items as Json[]).map((i) => String(i.id)));
      expect(open.length).toBeGreaterThanOrEqual(1);
      expect(open.every((n) => n === 0)).toBe(true);
      // While the next copy runs, the story is edited elsewhere: the writing transaction's checks
      // refuse it, and the copy made for it is deleted again.
      const etag = String((done.story as Json).etag);
      store.hooks.onCall = async () => {
        store.hooks.onCall = undefined;
        await database.db.execute(sql`
          UPDATE stories SET title = title || ' (edited)', version = version + 1, updated_at = now()
           WHERE id = ${story.id}::uuid`);
      };
      const before = new Set(store.objects.keys());
      const res = await promote(story.id, etag, [b]);
      expect([409, 412]).toContain(res.status);
      expect([...store.objects.keys()].filter((k) => !before.has(k))).toEqual([]);
      expect(await promotedFrom([b])).toEqual([]);
    } finally {
      store.hooks.onCall = undefined;
    }
  });

  test('P-1394: unpromote deletes the objects after its commit; one that fails stays listed for the worker', async () => {
    const story = await newStory();
    const submission = await share();
    const [a] = [await photo(submission)];
    const done = await ok(await promote(story.id, story.etag, [a]));
    const id = String((done.items as Json[])[0]!.id);
    mediaIds.push(id);
    const variant = `cms/${id}/w640.webp`;
    await database.db.execute(sql`
      UPDATE media_library
         SET processed_at = now(),
             renditions = ${JSON.stringify([{ key: variant, mime: 'image/webp', bytes: 3 }])}::jsonb
       WHERE id = ${id}::uuid`);
    store.objects.set(`variants/${variant}`, JPEG);
    store.failDelete.add(variant);
    const open: number[] = [];
    store.hooks.onCall = async () => {
      open.push(await openAdminTx());
    };
    try {
      const removed = await ok(
        await call(
          editor,
          'DELETE',
          `/cms/stories/${story.id}/photos/${id}`,
          { reason },
          String((done.story as Json).etag),
        ),
      );
      expect(removed.photo_ids).toEqual([]);
      // The row and audit committed; the deletes ran after, with no transaction open.
      expect(open.every((n) => n === 0)).toBe(true);
      expect(await promotedFrom([a])).toEqual([]);
      expect(await audits(story.id, 'cms.story.photos_unpromote')).toHaveLength(1);
      // The original went and its row with it; the failed variant stays, listed for the worker.
      expect(store.objects.has(`variants/${variant}`)).toBe(true);
      expect(await listedDeletions(id)).toEqual([{ bucket: 'variants', attempts: 0 }]);
    } finally {
      store.hooks.onCall = undefined;
      store.failDelete.delete(variant);
      await database.db.execute(sql`
        DELETE FROM media_object_deletions WHERE storage_key LIKE ${`cms/${id}/%`}`);
    }
  });

  test('rule b: PATCH refuses a photo not promoted for the story (another story’s, or a library image); a reorder of its own passes; publish refuses one set behind its back', async () => {
    const story = await newStory();
    const other = await newStory();
    const [s1, s2] = [await share(), await share()];
    const own = await ok(await promote(story.id, story.etag, [await photo(s1), await photo(s1)]));
    const theirs = await ok(await promote(other.id, other.etag, [await photo(s2)]));
    const ownIds = (own.items as Json[]).map((i) => String(i.id));
    const theirId = String((theirs.items as Json[])[0]!.id);
    mediaIds.push(...ownIds, theirId);
    const [library] = (await database.db.execute(sql`
      INSERT INTO media_library (storage_key, kind, mime_type, bytes, alt_text_key, licence,
             licence_ref, consent_ref, is_real_member_or_model, status, processed_at)
      VALUES (${`cms/${crypto.randomUUID()}/own.jpg`}, 'image', 'image/jpeg', 1, 'alt.story',
              'owned', 'LIC-1', ${release}, true, 'ready', now())
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    mediaIds.push(library!.id);
    let etag = String((own.story as Json).etag);

    expect(
      await refusals(
        await call(
          editor,
          'PATCH',
          `/cms/stories/${story.id}`,
          { photo_ids: [ownIds[0], theirId, library!.id], reason },
          etag,
        ),
      ),
    ).toEqual(['photo_ids.1:photo_not_promoted', 'photo_ids.2:photo_not_promoted']);
    const reordered = await ok(
      await call(
        editor,
        'PATCH',
        `/cms/stories/${story.id}`,
        { photo_ids: [ownIds[1], ownIds[0]], reason },
        etag,
      ),
    );
    expect(reordered.photo_ids).toEqual([ownIds[1], ownIds[0]]);
    etag = String(reordered.etag);

    // Set behind the API's back: publish refuses it (rule 8), with its photos processed.
    await database.db.execute(sql`
      UPDATE media_library SET processed_at = now() WHERE id = ANY(${`{${ownIds.join(',')}}`}::uuid[])`);
    await database.db.execute(sql`
      UPDATE stories SET photo_ids = ${`{${[ownIds[1], library!.id].join(',')}}`}::uuid[]
       WHERE id = ${story.id}::uuid`);
    const submitted = await ok(
      await call(editor, 'POST', `/cms/stories/${story.id}/submit`, { reason }, etag),
    );
    const approved = await ok(
      await call(
        reviewer,
        'POST',
        `/cms/stories/${story.id}/approve`,
        { reason },
        String(submitted.etag),
      ),
    );
    expect(
      await refusals(
        await call(
          reviewer,
          'POST',
          `/cms/stories/${story.id}/publish`,
          { reason },
          String(approved.etag),
        ),
      ),
    ).toEqual(['photo_ids.1:photo_not_promoted']);
  });
});

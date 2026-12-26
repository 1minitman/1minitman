import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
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
import { createHash } from 'node:crypto';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import type { ObjectRef, ObjectStorage } from '../../platform/storage';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { rule6 } from './domain/validator';
import { createCmsMediaService } from './index';
import { publishFacts } from './infrastructure/cms-store';

// The A28 media library on PostgreSQL through the app (MOD-15-API-05, P-0769; TRX-544; rules 6
// and 15; coordinator rulings of 22 Dec 2026): the upload (rule 6 checked, a signed PUT to
// quarantine at a key the API makes, audited without the key), the complete (the member complete's
// checks: ready, or rejected and deleted on a mismatch, audited once), the list and read with
// usage, the edit under If-Match, and the publish validator refusing an item not ready. The
// object store is in memory; items, content rows, roles and admins are this run's own.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(adminUrl);
const REASON = 'Adding the launch hero illustration';
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 1, 2,
]);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** An in-memory object store with the port's semantics. */
const memoryStorage = () => {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const name = (ref: ObjectRef) => `${ref.bucket}/${ref.key}`;
  const storage: ObjectStorage = {
    presignUpload: (declaration, options) => ({
      method: 'PUT' as const,
      bytes: declaration.bytes,
      url: `https://put.example.test/quarantine/${declaration.key}`,
      headers: { 'Content-Type': declaration.contentType },
      expiresAt: new Date(Date.now() + (options?.expiresInSeconds ?? 0) * 1000),
    }),
    presignDownload: (ref) => ({
      url: `https://get.example.test/${ref.bucket}/${ref.key}`,
      expiresAt: new Date(),
    }),
    head: (ref) => {
      const found = objects.get(name(ref));
      return Promise.resolve(
        found ? { bytes: found.bytes.length, contentType: found.contentType, etag: 'e' } : null,
      );
    },
    digest: (ref, { maxBytes }) => {
      const found = objects.get(name(ref));
      if (!found) return Promise.resolve({ outcome: 'missing' as const });
      if (found.bytes.length > maxBytes) return Promise.resolve({ outcome: 'too_large' as const });
      return Promise.resolve({
        outcome: 'hashed' as const,
        sha256: sha(found.bytes),
        bytes: found.bytes.length,
        head: found.bytes.slice(0, 16),
      });
    },
    copy: () => Promise.resolve(),
    delete: (ref) => {
      objects.delete(name(ref));
      return Promise.resolve();
    },
  } as ObjectStorage;
  const put = (key: string, bytes: Uint8Array, contentType = 'image/png') =>
    objects.set(`quarantine/${key}`, { bytes, contentType });
  const has = (key: string) => objects.has(`quarantine/${key}`);
  return { storage, put, has };
};

/** The approved `cms.media.*` values (0237), with the shared URL life. */
const LIMITS: Record<string, unknown> = {
  'cms.media.mime_types': {
    image: ['image/jpeg', 'image/png', 'image/webp'],
    illustration: ['image/png', 'image/webp'],
    video: ['video/mp4'],
    document: ['application/pdf'],
  },
  'cms.media.max_bytes': { image: 10485760, illustration: 5242880, video: 104857600 },
  'media.upload.url_ttl_seconds': 600,
};

describe.skipIf(!ready)('the media library on PostgreSQL (P-0769)', () => {
  let database: Database;
  let access: AdminAccess;
  let adminApp: ReturnType<typeof createApp>;
  const objects = memoryStorage();
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const media: string[] = [];
  const blocks: string[] = [];
  const pages: string[] = [];

  interface Who {
    adminId: string;
    cookie: string;
  }
  let editor: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'P-0769 test' })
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
          email: `media.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Media Admin',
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
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, cookie };
  };

  const call = (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    adminApp.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

  const upload = async (over: Record<string, unknown> = {}) => {
    const res = await call(editor, 'POST', '/cms/media/upload-url', {
      kind: 'illustration',
      mime_type: 'image/png',
      bytes: PNG.length,
      sha256: sha(PNG),
      file_name: 'hero.png',
      alt_text_key: 'alt.hero',
      licence: 'owned',
      licence_ref: `LOG-${run}`,
      reason: REASON,
      ...over,
    });
    const body = await json(res);
    if (res.status === 201) media.push(String(body.media_id));
    return { res, body };
  };
  const complete = (id: string) =>
    call(editor, 'POST', `/cms/media/${id}/complete`, { reason: REASON });
  const stored = async (id: string) => {
    const [row] = (await database.db.execute(sql`
      SELECT storage_key, status, version, sha256 FROM media_library WHERE id = ${id}::uuid`)) as unknown as {
      storage_key: string;
      status: string;
      version: number;
      sha256: string;
    }[];
    return row!;
  };
  const audit = (id: string) =>
    database.db
      .select({ action: adminAuditLog.action, after: adminAuditLog.after })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.targetId, id))
      .orderBy(asc(adminAuditLog.id));
  /** An item uploaded and completed. */
  const readyItem = async () => {
    const { body } = await upload();
    const id = String(body.media_id);
    objects.put((await stored(id)).storage_key, PNG);
    expect((await complete(id)).status).toBe(200);
    return id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    editor = await makeAdmin('editor', await role('cms_media', ['content.manage']));
    const base = testAppDeps();
    adminApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        cms: {
          media: createCmsMediaService({
            database,
            config: { get: (key: string) => Promise.resolve(LIMITS[key] ?? null) } as never,
            storage: objects.storage,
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
          if (pages.length > 0) {
            await tx.execute(
              sql`DELETE FROM site_pages WHERE id = ANY(${`{${pages.join(',')}}`}::uuid[])`,
            );
          }
          if (blocks.length > 0) {
            await tx.execute(
              sql`DELETE FROM site_blocks WHERE id = ANY(${`{${blocks.join(',')}}`}::uuid[])`,
            );
          }
          if (media.length > 0) {
            await tx.execute(
              sql`DELETE FROM media_library WHERE id = ANY(${`{${media.join(',')}}`}::uuid[])`,
            );
          }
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
    await database.close();
  });

  test('upload: rule 6 checked, a signed PUT at cms/<id>/<name>, uploading; audited without the key or hash', async () => {
    const { res, body } = await upload();
    expect(res.status).toBe(201);
    const id = String(body.media_id);
    expect(body.url).toBe(`https://put.example.test/quarantine/cms/${id}/hero.png`);
    expect(body.headers).toEqual({
      'Content-Type': 'image/png',
      'Content-Length': String(PNG.length),
    });
    expect(await stored(id)).toEqual({
      storage_key: `cms/${id}/hero.png`,
      status: 'uploading',
      version: 1,
      sha256: sha(PNG),
    });
    const rows = await audit(id);
    expect(rows.map((r) => r.action)).toEqual(['cms.media.upload']);
    const after = JSON.stringify(rows[0]!.after);
    expect(after).not.toContain('cms/');
    expect(after).not.toContain(sha(PNG));
    // Rule 6 refused before anything is stored or audited.
    const before = media.length;
    expect((await upload({ alt_text_key: null })).res.status).toBe(422);
    expect((await upload({ is_real_member_or_model: true })).res.status).toBe(422);
    expect((await upload({ kind: 'svg', mime_type: 'image/svg+xml' })).res.status).toBe(415);
    expect((await upload({ bytes: 5242881 })).res.status).toBe(413);
    expect(media.length).toBe(before);
  });

  test('complete: ready once the file matches, audited once; a repeat answers the item and writes nothing', async () => {
    const { body } = await upload();
    const id = String(body.media_id);
    // Not arrived yet: 409, still uploading, nothing audited beyond the upload.
    const early = await complete(id);
    expect(early.status).toBe(409);
    expect(await json(early)).toMatchObject({ reason: 'upload_mismatch', cause: 'missing' });
    expect((await stored(id)).status).toBe('uploading');
    objects.put(`cms/${id}/hero.png`, PNG);
    const done = await complete(id);
    expect(done.status).toBe(200);
    expect(await json(done)).toMatchObject({ id, status: 'ready', version: 2, usage_count: 0 });
    expect((await complete(id)).status).toBe(200);
    expect((await audit(id)).map((r) => [r.action, r.after])).toEqual([
      ['cms.media.upload', expect.anything()],
      ['cms.media.complete', expect.objectContaining({ status: 'ready' })],
    ]);
  });

  test('complete: a file that does not match is deleted and the item rejected, audited once', async () => {
    for (const [bytes, contentType] of [
      [new Uint8Array(PNG.length).fill(7), 'image/png'],
      [PNG, 'image/webp'],
    ] as const) {
      const { body } = await upload();
      const id = String(body.media_id);
      const key = `cms/${id}/hero.png`;
      objects.put(key, bytes, contentType);
      const res = await complete(id);
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({ reason: 'upload_mismatch' });
      expect(objects.has(key)).toBe(false);
      expect((await stored(id)).status).toBe('rejected');
      expect((await audit(id)).map((r) => r.action)).toEqual([
        'cms.media.upload',
        'cms.media.complete',
      ]);
    }
  });

  test('complete: each check has its own cause: a changed byte after a good header is hash_mismatch, a matching hash of bytes that are not the declared type is type_mismatch (#807 review)', async () => {
    // (a) The PNG header intact, one later byte changed: the signature passes, the digest does not.
    const altered = PNG.slice();
    altered[15] = altered[15]! ^ 0xff;
    // (b) Not a PNG at all, declared as one with its own true hash: the digest passes, the
    // signature does not.
    const notPng = new Uint8Array(PNG.length).fill(7);
    for (const [bytes, declared, cause] of [
      [altered, sha(PNG), 'hash_mismatch'],
      [notPng, sha(notPng), 'type_mismatch'],
    ] as const) {
      const { body } = await upload({ sha256: declared });
      const id = String(body.media_id);
      const key = `cms/${id}/hero.png`;
      objects.put(key, bytes, 'image/png');
      const res = await complete(id);
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({ reason: 'upload_mismatch', cause });
      expect(objects.has(key)).toBe(false);
      expect((await stored(id)).status).toBe('rejected');
    }
  });

  test('usage: a block’s content and a page’s og image name the item; the list counts them, the read lists them', async () => {
    const id = await readyItem();
    const [block] = (await database.db.execute(sql`
      INSERT INTO site_blocks (key, locale, kind, content)
      VALUES (${`p0769_${letters}`}, 'en', 'family_strip', ${JSON.stringify({ illustration: id })}::jsonb)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    blocks.push(block!.id);
    const [page] = (await database.db.execute(sql`
      INSERT INTO site_pages (slug, locale, template, title, og_image_id)
      VALUES (${`/p0769-${letters}`}, 'en', 'about', 'Synthetic', ${id}::uuid)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    pages.push(page!.id);
    const read = await call(editor, 'GET', `/cms/media/${id}`);
    expect(read.status).toBe(200);
    expect(read.headers.get('etag')).toBe('"2"');
    const detail = await json(read);
    expect(detail.usage).toEqual([
      { table: 'site_blocks', id: block!.id, field: 'content' },
      { table: 'site_pages', id: page!.id, field: 'og_image_id' },
    ]);
    expect(detail.usage_count).toBe(2);
    const list = await json(await call(editor, 'GET', '/cms/media?status=ready&limit=100'));
    const listed = (list.items as { id: string; usage_count: number }[]).find((i) => i.id === id);
    expect(listed?.usage_count).toBe(2);
    expect(JSON.stringify(list)).not.toContain('storage_key');
    // Rule 15: an id that is not a library item (a member's media lives elsewhere) is 404.
    expect((await call(editor, 'GET', `/cms/media/${crypto.randomUUID()}`)).status).toBe(404);
  });

  test('edit: If-Match on the version; rule 6 on the item as changed; archive; audited with before and after', async () => {
    const id = await readyItem();
    const edit = (body: Record<string, unknown>, tag: string) =>
      call(editor, 'PATCH', `/cms/media/${id}`, { ...body, reason: REASON }, { 'if-match': tag });
    expect((await edit({ credit: 'Studio' }, '"1"')).status).toBe(412);
    const changed = await edit(
      { credit: 'Studio', archived: true, focal_point: { x: 0.5, y: 0.25 } },
      '"2"',
    );
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).toBe('"3"');
    expect(await json(changed)).toMatchObject({
      credit: 'Studio',
      focal_point: { x: 0.5, y: 0.25 },
      version: 3,
      archived_at: expect.any(String),
    });
    expect((await edit({ alt_text_key: null }, '"3"')).status).toBe(422);
    expect((await edit({ dark_variant_id: id }, '"3"')).status).toBe(422);
    expect((await edit({ dark_variant_id: crypto.randomUUID() }, '"3"')).status).toBe(422);
    expect((await stored(id)).version).toBe(3);
    const rows = await audit(id);
    expect(rows.map((r) => r.action)).toEqual([
      'cms.media.upload',
      'cms.media.complete',
      'cms.media.update',
    ]);
    expect(rows[2]!.after).toMatchObject({ credit: 'Studio', archived: true });
  });

  // P-1054 (TRX-830, M10 stage 1): the couple's withdrawal is not undone from the library.
  test("unarchiving a withdrawn story's photo is refused", async () => {
    const id = await readyItem();
    const other = await readyItem();
    const edit = (target: string, body: Record<string, unknown>, tag: string) =>
      call(
        editor,
        'PATCH',
        `/cms/media/${target}`,
        { ...body, reason: REASON },
        { 'if-match': tag },
      );
    expect((await edit(id, { archived: true }, '"2"')).status).toBe(200);
    expect((await edit(other, { archived: true }, '"2"')).status).toBe(200);
    const [story] = (await database.db.execute(sql`
      INSERT INTO stories (slug, locale, title, body_md, consent_scopes, photo_ids, consent_status,
                           withdrawn_at)
      VALUES (${`p1054-story-${run}`}, 'en', 'Synthetic story', 'Body', '{text,photos}',
              ARRAY[${id}]::uuid[], 'withdrawn', now())
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    try {
      const refused = await edit(id, { archived: false }, '"3"');
      expect(refused.status).toBe(422);
      expect(JSON.stringify(await json(refused))).toContain('consent_withdrawn');
      expect((await stored(id)).version).toBe(3);
      // Another archived item, no withdrawn story: unarchived as before.
      const back = await edit(other, { archived: false }, '"3"');
      expect(back.status).toBe(200);
      expect(await json(back)).toMatchObject({ archived_at: null, version: 4 });
    } finally {
      await database.db.execute(sql`DELETE FROM stories WHERE id = ${story!.id}::uuid`);
    }
  });

  test('Q1: the publish validator refuses an item not ready, and (P-0857) a ready image not yet processed; a processed one passes rule 6', async () => {
    const { body } = await upload();
    const pending = String(body.media_id);
    const done = await readyItem();
    const check = () =>
      withAdminTx(database, async (tx) => {
        const reasons = async (mediaId: string) =>
          rule6(
            await publishFacts(tx, 'site_blocks', {
              id: crypto.randomUUID(),
              content: { illustration: mediaId },
            }),
          ).map((i) => i.reason);
        return { pending: await reasons(pending), done: await reasons(done) };
      });
    expect(await check()).toEqual({ pending: ['media_not_ready'], done: ['media_unprocessed'] });
    // What cms.media.process records when it has made the renditions (worker, P-0857).
    await database.db.execute(sql`
      UPDATE media_library SET processed_at = now() WHERE id = ${done}::uuid`);
    expect(await check()).toEqual({ pending: ['media_not_ready'], done: [] });
  });

  test('P-0857: a ready item not processed is queued again (attempts and error cleared, audited); a processed or uploading one is 409', async () => {
    const id = await readyItem();
    await database.db.execute(sql`
      UPDATE media_library
         SET processing_attempts = 3, last_error = 'transcode_failed', next_attempt_at = now()
       WHERE id = ${id}::uuid`);
    const requeued = await call(editor, 'POST', `/cms/media/${id}/reprocess`, { reason: REASON });
    expect(requeued.status).toBe(200);
    expect(await json(requeued)).toMatchObject({
      processing_attempts: 0,
      last_error: null,
      processed_at: null,
    });
    const [row] = (await database.db.execute(sql`
      SELECT next_attempt_at FROM media_library WHERE id = ${id}::uuid`)) as unknown as {
      next_attempt_at: unknown;
    }[];
    expect(row!.next_attempt_at).toBeNull();
    expect((await audit(id)).map((r) => r.action)).toContain('cms.media.reprocess');

    await database.db.execute(
      sql`UPDATE media_library SET processed_at = now() WHERE id = ${id}::uuid`,
    );
    expect(
      (await call(editor, 'POST', `/cms/media/${id}/reprocess`, { reason: REASON })).status,
    ).toBe(409);
    const { body } = await upload();
    expect(
      (
        await call(editor, 'POST', `/cms/media/${String(body.media_id)}/reprocess`, {
          reason: REASON,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(editor, 'POST', `/cms/media/${crypto.randomUUID()}/reprocess`, {
          reason: REASON,
        })
      ).status,
    ).toBe(404);
  });
});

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
import { createAdminPrivacyRequestStore, createPrivacyEvidenceService } from './index';

// Privacy request evidence on PostgreSQL through the app (P-0759; TRX-536; GAP-MOD16-58; MOD-16
// rule 28; coordinator rulings Q1, Q5 of 21 Dec 2026): the upload (a signed PUT to quarantine,
// audited with type and size only), the complete (the member complete's checks), the list (no key,
// hash or link), the audited view of the clean copy, and the request's evidence list on PATCH.
// The object store is in memory; requests, files, roles and admins are this run's own and removed.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(adminUrl);
const REASON = 'Birth-date rectification evidence for the test';
const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 2, 3,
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
    presignDownload: (ref, options) => ({
      url: `https://get.example.test/${ref.bucket}/${ref.key}?ttl=${options?.expiresInSeconds}`,
      expiresAt: new Date(Date.now() + (options?.expiresInSeconds ?? 0) * 1000),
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
  const put = (key: string, bytes: Uint8Array, contentType = 'image/jpeg') =>
    objects.set(`quarantine/${key}`, { bytes, contentType });
  const has = (bucket: string, key: string) => objects.has(`${bucket}/${key}`);
  return { storage, put, has };
};

/** `media.upload.*` with the evidence entries set (seeded cleared, 0111). */
const LIMITS: Record<string, unknown> = {
  'media.upload.mime_types': {
    photo: ['image/jpeg'],
    clip: ['video/mp4'],
    voice_prompt: ['audio/mp4'],
    evidence: ['image/jpeg', 'image/png', 'application/pdf'],
  },
  'media.upload.max_bytes': { photo: 1000, clip: 1000, voice_prompt: 1000, evidence: 64 },
  'media.upload.url_ttl_seconds': 600,
  // P-0995: an opened file's link lives `storage.download_url_seconds`.
  'storage.download_url_seconds': 150,
};

describe.skipIf(!ready)('privacy request evidence on PostgreSQL (P-0759)', () => {
  let database: Database;
  let access: AdminAccess;
  let adminApp: ReturnType<typeof createApp>;
  const objects = memoryStorage();
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const requests: string[] = [];

  interface Who {
    adminId: string;
    cookie: string;
  }
  let officer: Who;
  let bare: Who;
  // P-1008: the list's cap, set by the test that reads it.
  let evidenceMax = 10;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'P-0759 test' })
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
          email: `evidence.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Evidence Admin',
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

  const call = (who: Who, method: string, path: string, body?: unknown) =>
    adminApp.request(`/admin/v1${path}`, {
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

  const request = async (status = 'open') => {
    const [row] = (await database.db.execute(sql`
      INSERT INTO privacy_requests (kind, due_at, source, contact_email, status, completed_at)
      VALUES ('rectify', now() + interval '30 days', 'email', ${`evidence.${run}@example.test`},
              ${status}, ${status === 'completed' ? sql`now()` : sql`NULL`})
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    requests.push(row!.id);
    return row!.id;
  };
  const upload = (requestId: string, over: Record<string, unknown> = {}, who = officer) =>
    call(who, 'POST', `/privacy/requests/${requestId}/evidence/upload-url`, {
      mime_type: 'image/jpeg',
      bytes: JPEG.length,
      sha256: sha(JPEG),
      reason: REASON,
      ...over,
    });
  /** An uploaded, completed and processed file (as privacy_evidence.process leaves it). */
  const processed = async (requestId: string) => {
    const { evidence_id: id } = (await json(await upload(requestId))) as { evidence_id: string };
    objects.put(`privacy/${requestId}/${id}`, JPEG);
    expect(
      (await call(officer, 'POST', `/privacy/requests/${requestId}/evidence/${id}/complete`))
        .status,
    ).toBe(200);
    await database.db.execute(sql`
      UPDATE privacy_evidence SET status = 'active', processed_at = now() WHERE id = ${id}::uuid`);
    return id;
  };
  const audit = async (requestId: string) =>
    database.db
      .select({ action: adminAuditLog.action, after: adminAuditLog.after })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.targetId, requestId))
      .orderBy(asc(adminAuditLog.id));
  const patch = (requestId: string, ids: string[]) =>
    call(officer, 'PATCH', `/privacy/requests/${requestId}`, {
      evidence_media_ids: ids,
      reason: REASON,
    });

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    officer = await makeAdmin('officer', await role('dpo_ev', ['privacy.requests']));
    bare = await makeAdmin('bare', await role('reader_ev', ['users.read']));
    const base = testAppDeps();
    adminApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        privacyRequests: createAdminPrivacyRequestStore(database),
        privacyEvidenceMax: () => Promise.resolve(evidenceMax),
        privacyEvidence: createPrivacyEvidenceService({
          database,
          config: { get: (key: string) => Promise.resolve(LIMITS[key] ?? null) } as never,
          storage: objects.storage,
          appEnv: 'production',
          logger: base.logger,
        }),
      },
    });
  });

  afterAll(async () => {
    const reqs = `{${requests.join(',')}}`;
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (requests.length > 0) {
            await tx.execute(
              sql`UPDATE privacy_requests SET evidence_media_ids = '{}' WHERE id = ANY(${reqs}::uuid[])`,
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
    // No login deletes evidence (roles.sql): the rows stay with their synthetic requests, which
    // the RESTRICT key then keeps too. They name no person.
    await database.close();
  });

  test('upload: a signed PUT to quarantine at privacy/<request>/<id>; no-store; audited with type and size only', async () => {
    const r = await request();
    const res = await upload(r);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await json(res)) as {
      evidence_id: string;
      url: string;
      headers: Record<string, string>;
    };
    expect(body.url).toBe(`https://put.example.test/quarantine/privacy/${r}/${body.evidence_id}`);
    expect(body.headers).toEqual({
      'Content-Type': 'image/jpeg',
      'Content-Length': String(JPEG.length),
    });
    const [row] = (await database.db.execute(sql`
      SELECT status, uploaded_by::text AS by, sha256 FROM privacy_evidence
       WHERE id = ${body.evidence_id}::uuid`)) as unknown as Record<string, unknown>[];
    expect(row).toEqual({ status: 'quarantine', by: officer.adminId, sha256: sha(JPEG) });
    const rows = await audit(r);
    expect(rows.map((x) => x.action)).toEqual(['privacy.evidence.upload']);
    expect(rows[0]!.after).toEqual({
      evidence_id: body.evidence_id,
      mime_type: 'image/jpeg',
      bytes: JPEG.length,
    });
  });

  test('upload refusals: a closed request 409, an unknown one 404, a type not allowed or a PDF in production 422, too large 413; nothing stored', async () => {
    const closed = await request('completed');
    expect((await upload(closed)).status).toBe(409);
    expect((await upload(crypto.randomUUID())).status).toBe(404);
    const open = await request();
    expect((await upload(open, { mime_type: 'image/webp' })).status).toBe(422);
    expect((await upload(open, { mime_type: 'application/pdf' })).status).toBe(422);
    expect((await upload(open, { bytes: 65 })).status).toBe(413);
    const [count] = (await database.db.execute(sql`
      SELECT count(*)::int AS n FROM privacy_evidence
       WHERE request_id IN (${closed}::uuid, ${open}::uuid)`)) as unknown as { n: number }[];
    expect(count!.n).toBe(0);
  });

  test('complete: missing 409 and kept; a wrong hash 409 and the upload deleted; a good one processing; a repeat answers the state', async () => {
    const r = await request();
    const { evidence_id: id } = (await json(await upload(r))) as { evidence_id: string };
    const key = `privacy/${r}/${id}`;
    const complete = () => call(officer, 'POST', `/privacy/requests/${r}/evidence/${id}/complete`);
    const missing = await complete();
    expect(missing.status).toBe(409);
    expect((await json(missing)).reason).toBe('upload_mismatch');
    const forged = new Uint8Array(JPEG);
    forged[17] = 9;
    objects.put(key, forged);
    expect((await complete()).status).toBe(409);
    expect(objects.has('quarantine', key)).toBe(false);
    objects.put(key, JPEG);
    const done = await complete();
    expect(done.status).toBe(200);
    expect(await json(done)).toMatchObject({ id, status: 'processing', listed: false });
    expect(await json(await complete())).toMatchObject({ id, status: 'processing' });
  });

  test('list: each file with its state and whether it is listed; never a key, a hash or a link', async () => {
    const r = await request();
    const a = await processed(r);
    expect((await patch(r, [a])).status).toBe(200);
    const res = await call(officer, 'GET', `/privacy/requests/${r}/evidence`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { items } = (await json(res)) as { items: Record<string, unknown>[] };
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: a,
      status: 'active',
      listed: true,
      mime_type: 'image/jpeg',
    });
    expect(Object.keys(items[0]!).sort()).toEqual([
      'bytes',
      'created_at',
      'deleted_at',
      'id',
      'listed',
      'mime_type',
      'status',
    ]);
    expect(JSON.stringify(items)).not.toContain(sha(JPEG));
  });

  test('view (Q5): processing 409 media_not_ready; processed a 300 s link to originals, audited each time; purged or rejected 409', async () => {
    const r = await request();
    const { evidence_id: pending } = (await json(await upload(r))) as { evidence_id: string };
    const view = (id: string) =>
      call(officer, 'POST', `/privacy/requests/${r}/evidence/${id}/view`, { reason: REASON });
    expect((await json(await view(pending))).reason).toBe('media_not_ready');
    const id = await processed(r);
    const res = await view(id);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await json(res)).url).toBe(
      `https://get.example.test/originals/privacy/${r}/${id}?ttl=150`,
    );
    await view(id);
    const views = (await audit(r)).filter((x) => x.action === 'privacy.evidence.view');
    expect(views.map((x) => x.after)).toEqual([{ evidence_id: id }, { evidence_id: id }]);
    await database.db.execute(sql`
      UPDATE privacy_evidence SET status = 'deleted', deleted_at = now(), sha256 = NULL
       WHERE id = ${id}::uuid`);
    const purged = await view(id);
    expect(purged.status).toBe(409);
    expect((await json(purged)).reason).toBe('illegal_state');
    await database.db.execute(sql`
      UPDATE privacy_evidence SET status = 'rejected' WHERE id = ${pending}::uuid`);
    expect((await view(pending)).status).toBe(409);
  });

  test('PATCH evidence_media_ids: own processed files, each once; another request’s, a processing one or a repeat 422 on evidence_media_ids; a purged id may stay; audited with ids', async () => {
    const r = await request();
    const other = await request();
    const mine = await processed(r);
    const theirs = await processed(other);
    const { evidence_id: pending } = (await json(await upload(r))) as { evidence_id: string };
    for (const ids of [[theirs], [pending], [mine, mine], [crypto.randomUUID()]]) {
      const res = await patch(r, ids);
      expect(res.status).toBe(422);
      expect(((await json(res)).errors as { path: string }[])[0]!.path).toBe('evidence_media_ids');
    }
    expect((await patch(r, [mine])).status).toBe(200);
    await database.db.execute(sql`
      UPDATE privacy_evidence SET status = 'deleted', deleted_at = now(), sha256 = NULL
       WHERE id = ${mine}::uuid`);
    const second = await processed(r);
    expect((await patch(r, [mine, second])).status).toBe(200);
    const updates = (await audit(r)).filter((x) => x.action === 'privacy.request.update');
    expect(updates.at(-1)!.after).toMatchObject({ evidence_media_ids: [mine, second] });
  });

  test('PATCH evidence_media_ids: at most privacy.evidence_max files, read per request (P-1008)', async () => {
    const r = await request();
    const first = await processed(r);
    const second = await processed(r);
    try {
      evidenceMax = 1;
      const res = await patch(r, [first, second]);
      expect(res.status).toBe(422);
      expect((await json(res)).errors).toEqual([
        { path: 'evidence_media_ids', code: 'too_long', message: 'Too many files (at most 1)' },
      ]);
      evidenceMax = 2;
      expect((await patch(r, [first, second])).status).toBe(200);
    } finally {
      evidenceMax = 10;
    }
  });

  test('a closed request’s list does not change (409)', async () => {
    const r = await request();
    const id = await processed(r);
    await database.db.execute(sql`
      UPDATE privacy_requests SET status = 'completed', completed_at = now() WHERE id = ${r}::uuid`);
    expect((await patch(r, [id])).status).toBe(409);
  });

  test('without privacy.requests every evidence route is refused (403)', async () => {
    const r = await request();
    const id = crypto.randomUUID();
    expect((await upload(r, {}, bare)).status).toBe(403);
    expect(
      (await call(bare, 'POST', `/privacy/requests/${r}/evidence/${id}/complete`)).status,
    ).toBe(403);
    expect((await call(bare, 'GET', `/privacy/requests/${r}/evidence`)).status).toBe(403);
    expect(
      (await call(bare, 'POST', `/privacy/requests/${r}/evidence/${id}/view`, { reason: REASON }))
        .status,
    ).toBe(403);
  });
});

describe('privacy evidence limits', () => {
  test('evidence limits not set: the upload answers 503, nothing stored', async () => {
    const service = createPrivacyEvidenceService({
      database: {} as never,
      config: { get: () => Promise.resolve(null) } as never,
      storage: memoryStorage().storage,
      appEnv: 'local',
      logger: { warn: () => {} } as never,
    });
    const refused = await service
      .upload({ actorKind: 'system' }, crypto.randomUUID(), {
        mimeType: 'image/jpeg',
        bytes: 10,
        sha256: 'a'.repeat(64),
      })
      .catch((error: unknown) => error as { code?: string });
    expect((refused as { code?: string }).code).toBe('dependency_unavailable');
  });
});

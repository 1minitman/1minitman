import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  ANNOUNCEMENT_PUBLISH_ACTION,
  createAnnouncementRepository,
  registerAnnouncementExecutors,
} from './index';
import { publishExecutor } from './infrastructure/announcement-executors';

// MOD-11-API-05c on PostgreSQL: the admin announcement endpoints ([ADM A26]; rule 18;
// GAP-MOD11-41 to -48) and the publish executor on the MOD-01 engine. The announcements this
// file writes are made by its own synthetic admins and removed after, with their keys.

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('the admin announcement API on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const key = (part: string) => `test.api05c_${letters}.${part}`;
  const admins: string[] = [];
  const roleIds: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let editor: Who;
  let decider: Who;
  let bare: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'announce test' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (label: string, roleId?: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Announcement Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      if (roleId) {
        await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
      }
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
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  const clear = () =>
    withAdminTx(database, async (tx) => {
      if (admins.length > 0) {
        await tx.execute(
          sql`DELETE FROM in_app_announcements
               WHERE created_by = ANY (${`{${admins.join(',')}}`}::uuid[])`,
        );
      }
      await tx.execute(sql`DELETE FROM i18n_strings WHERE key LIKE ${`test.api05c_${letters}.%`}`);
    });

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerAnnouncementExecutors(access.approvalRegistry);
    editor = await makeAdmin('editor', await role('edits', ['announcements.manage']));
    decider = await makeAdmin(
      'decider',
      await role('decides', ['approvals.decide', 'announcements.manage']),
    );
    bare = await makeAdmin('bare');
    await withAdminTx(database, (tx) =>
      // English title and body published; the CTA label only as a draft.
      tx.execute(sql`
        INSERT INTO i18n_strings (key, locale, value, is_icu, status)
        VALUES (${key('title')}, 'en', 'Title', true, 'published'),
               (${key('body')}, 'en', 'Body', true, 'published'),
               (${key('cta')}, 'en', 'Open', true, 'draft')`),
    );
    const base = testAppDeps();
    const surfaces = {
      ...base.surfaces,
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: { readMe: access.readMe, approvals: access.approvals },
    };
    app = createApp({
      ...base,
      surfaces: {
        ...surfaces,
        notificationAnnouncements: { repository: createAnnouncementRepository(database) },
      },
    });
    unwiredApp = createApp({ ...base, surfaces });
  });

  afterAll(async () => {
    await clear();
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  const call = (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    target = app,
  ) =>
    target.request(`/admin/v1${path}`, {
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
  const reason = 'a synthetic announcement change for the test';
  const fieldOf = async (res: Response) =>
    ((await json(res)).errors as { path: string }[] | undefined)?.[0]?.path;
  const etag = async (id: string) =>
    (await call(editor, 'GET', `/announcements/${id}`)).headers.get('etag') ?? '';
  const patch = async (id: string, body: Record<string, unknown>, who = editor) =>
    call(who, 'PATCH', `/announcements/${id}`, { reason, ...body }, { 'if-match': await etag(id) });
  const actions = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(asc(adminAuditLog.chainSeq))
    ).map((row) => row.action);
  const lastAudit = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action, after: adminAuditLog.after })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(desc(adminAuditLog.chainSeq))
        .limit(1)
    )[0];
  const stored = async (id: string) =>
    (
      (await database.db.execute(
        sql`SELECT status::text AS status, approval_id FROM in_app_announcements WHERE id = ${id}`,
      )) as unknown as { status: string; approval_id: string | null }[]
    )[0];
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'announce-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  const draft = {
    title_key: key('title'),
    body_key: key('body'),
    placement: ['home_banner'],
    audience: { countries: ['NG'] },
    starts_at: '2026-12-01T08:00:00Z',
  };
  const create = async (body: Record<string, unknown> = {}) => {
    const res = await call(editor, 'POST', '/announcements', { ...draft, ...body, reason });
    expect(res.status).toBe(201);
    return (await json(res)).id as string;
  };

  test('create: a draft with the table defaults, its ETag, audited', async () => {
    const res = await call(editor, 'POST', '/announcements', { ...draft, reason });
    expect(res.status).toBe(201);
    expect(res.headers.get('etag')).toMatch(/^"\d+"$/);
    const body = await json(res);
    expect(body).toMatchObject({
      status: 'draft',
      placement: ['home_banner'],
      audience: { countries: ['NG'] },
      dismissible: true,
      priority: 3,
      cta_label_key: null,
      ends_at: null,
      approval_id: null,
      created_by: editor.adminId,
    });
    expect(body).not.toHaveProperty('etag');
    expect(await lastAudit(body.id as string)).toMatchObject({ action: 'announcement.create' });
  });

  test('create refuses a bad audience, an unpaired CTA and an end before the start', async () => {
    const post = (body: Record<string, unknown>) =>
      call(editor, 'POST', '/announcements', { ...draft, reason, ...body });
    expect((await post({ audience: { active_within_days: 7 } })).status).toBe(422);
    expect(await fieldOf(await post({ cta_label_key: key('cta') }))).toBe('cta_deep_link');
    expect(await fieldOf(await post({ ends_at: '2026-11-30T08:00:00Z' }))).toBe('ends_at');
    expect((await call(editor, 'POST', '/announcements', { ...draft })).status).toBe(422);
  });

  test('reads: permission, 404, the list filters and its cursor; unwired is 503', async () => {
    const inbox = await create({ placement: ['inbox'] });
    expect((await call(bare, 'GET', '/announcements')).status).toBe(403);
    expect((await call(editor, 'GET', `/announcements/${crypto.randomUUID()}`)).status).toBe(404);
    const page = await json(await call(editor, 'GET', '/announcements?placement=inbox&limit=25'));
    expect((page.items as { id: string }[])[0]?.id).toBe(inbox);
    expect(
      (page.items as { placement: string[] }[]).every((a) => a.placement.includes('inbox')),
    ).toBe(true);
    // The cursor, a page of one at a time (the route's sizes are 25, 50 and 100).
    const repository = createAnnouncementRepository(database);
    const first = await repository.list({ limit: 1, status: 'draft' });
    expect(first.has_more).toBe(true);
    const next = await repository.list({ limit: 1, status: 'draft', cursor: first.next_cursor! });
    expect(next.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(String(next.items[0]?.id) < String(first.items[0]?.id)).toBe(true);
    expect(await fieldOf(await call(editor, 'GET', '/announcements?cursor=bad'))).toBe('cursor');
    expect((await call(editor, 'GET', '/announcements', undefined, {}, unwiredApp)).status).toBe(
      503,
    );
  });

  test('a PATCH needs its If-Match, a change, and a status on its own', async () => {
    const id = await create();
    const stale = await call(
      editor,
      'PATCH',
      `/announcements/${id}`,
      { reason, priority: 1 },
      { 'if-match': '"1"' },
    );
    expect(stale.status).toBe(412);
    expect(await fieldOf(await patch(id, {}))).toBe('');
    expect(await fieldOf(await patch(id, { status: 'published', priority: 1 }))).toBe('status');
    const changed = await patch(id, { priority: 1, ends_at: '2027-01-01T00:00:00Z' });
    expect(changed.status).toBe(200);
    expect(await json(changed)).toMatchObject({ priority: 1, ends_at: '2027-01-01T00:00:00.000Z' });
    expect(changed.headers.get('etag')).not.toBe(await etag(await create()));
    expect(await lastAudit(id)).toMatchObject({
      action: 'announcement.update',
      after: { priority: 1 },
    });
  });

  test('publish to a narrowed audience: at once, once every key has published English', async () => {
    const id = await create({ cta_label_key: key('cta'), cta_deep_link: 'discover' });
    // The CTA label is only a draft (GAP-MOD11-45).
    expect(await fieldOf(await patch(id, { status: 'published' }))).toBe('cta_label_key');
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE i18n_strings SET status = 'published' WHERE key = ${key('cta')}`),
    );
    const published = await patch(id, { status: 'published' });
    expect(published.status).toBe(200);
    expect(await json(published)).toMatchObject({ status: 'published', approval_id: null });
    expect(await lastAudit(id)).toMatchObject({
      action: 'announcement.update',
      after: { status: 'published' },
    });
    expect((await patch(id, { status: 'published' })).status).toBe(409);
  });

  test('a published announcement refuses a key change (409) and takes its end, priority and dismissible', async () => {
    const id = await create();
    expect((await patch(id, { status: 'published' })).status).toBe(200);
    for (const change of [
      { title_key: key('body') },
      { audience: {} },
      { placement: ['inbox'] },
      { starts_at: '2026-12-02T08:00:00Z' },
    ]) {
      const refused = await patch(id, change);
      expect(refused.status).toBe(409);
      expect(await json(refused)).toMatchObject({
        reason: 'illegal_state',
        cause: 'published_locked',
      });
    }
    const allowed = await patch(id, { dismissible: false, priority: 2 });
    expect(allowed.status).toBe(200);
    expect(await json(allowed)).toMatchObject({ dismissible: false, priority: 2 });
  });

  test('rule 18: publishing to every member is a request; it cannot skip the approval', async () => {
    const id = await create({ audience: {} });
    const asked = await patch(id, { status: 'published' });
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    expect(await stored(id)).toMatchObject({ status: 'draft', approval_id: null });
    expect(await lastAudit(id)).toMatchObject({
      action: `${ANNOUNCEMENT_PUBLISH_ACTION}.request`,
    });
    // The direct path refuses `{}`, and so does the table without an approval.
    const repository = createAnnouncementRepository(database);
    const context = {
      actorKind: 'admin' as const,
      adminId: editor.adminId,
      permissionKey: 'announcements.manage',
      reason,
    };
    expect(await repository.publish(context, id, (await etag(id)).replaceAll('"', ''))).toEqual({
      ok: false,
      code: 'illegal_state',
      details: { cause: 'approval_required' },
    });
    await expect(
      withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE in_app_announcements SET status = 'published' WHERE id = ${id}`),
      ),
    ).rejects.toThrow();
    // The requester cannot approve their own request; a second admin can.
    expect(await access.approvals.approve(actor(editor), approvalId, null)).toMatchObject({
      ok: false,
    });
    expect(await access.approvals.approve(actor(decider), approvalId, null)).toMatchObject({
      ok: true,
    });
    expect(await stored(id)).toEqual({ status: 'published', approval_id: approvalId });
    expect(await actions(id)).toEqual([
      'announcement.create',
      `${ANNOUNCEMENT_PUBLISH_ACTION}.request`,
      ANNOUNCEMENT_PUBLISH_ACTION,
    ]);
  });

  test('the executor refuses a request filed past the route: a stale ETag, a narrowed audience', async () => {
    const ask = (id: string, etag: string) =>
      access.approvals.request(
        {
          caller: { ip: '203.0.113.9', userAgent: 'announce-test' },
          adminId: editor.adminId,
          sessionId: editor.sessionId,
        },
        {
          action: ANNOUNCEMENT_PUBLISH_ACTION,
          targetId: id,
          change: { status: 'published', etag },
          reason,
        },
      );
    const everyone = await create({ audience: {} });
    expect(await ask(everyone, '1')).toMatchObject({ ok: false, code: 'precondition_failed' });
    const narrowed = await create();
    const tag = (await etag(narrowed)).replaceAll('"', '');
    expect(await ask(narrowed, tag)).toMatchObject({
      ok: false,
      code: 'illegal_state',
      details: { cause: 'not_everyone' },
    });
    // Nothing was filed for either.
    for (const id of [everyone, narrowed]) {
      expect(await actions(id)).toEqual(['announcement.create']);
    }
  });

  test('the executor publishes only a draft', async () => {
    const id = await create();
    expect((await patch(id, { status: 'published' })).status).toBe(200);
    await expect(
      withAdminTx(database, (tx) =>
        publishExecutor.execute(tx, {
          targetId: id,
          approvalId: crypto.randomUUID(),
          change: { status: 'published', etag: '1' },
        } as never),
      ),
    ).rejects.toThrow('is not a draft');
  });

  test('an edit while the request waits makes the approval stale, not a publish', async () => {
    const id = await create({ audience: {} });
    const asked = await patch(id, { status: 'published' });
    expect(asked.status).toBe(202);
    expect((await patch(id, { title_key: key('body') })).status).toBe(200);
    expect(
      await access.approvals.approve(
        actor(decider),
        (await json(asked)).approval_id as string,
        null,
      ),
    ).toMatchObject({ ok: false, code: 'approval_target_changed' });
    expect(await stored(id)).toMatchObject({ status: 'draft' });
  });

  test('end: archived, audited, final', async () => {
    const id = await create();
    expect((await patch(id, { status: 'published' })).status).toBe(200);
    const ended = await patch(id, { status: 'archived' });
    expect(ended.status).toBe(200);
    expect(await json(ended)).toMatchObject({ status: 'archived' });
    expect(await lastAudit(id)).toMatchObject({ action: 'announcement.end' });
    const again = await patch(id, { status: 'archived' });
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ cause: 'archived' });
    expect((await patch(id, { priority: 5 })).status).toBe(409);
    const missing = await call(
      editor,
      'PATCH',
      `/announcements/${crypto.randomUUID()}`,
      { reason, priority: 5 },
      { 'if-match': '"1"' },
    );
    expect(missing.status).toBe(404);
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { type TestTemplateCode, withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  createTemplateRepository,
  REQUIRED_CHANNELS_ACTION,
  registerTemplateExecutors,
} from './index';

// MOD-11-API-04a on PostgreSQL: the admin template endpoints ([ADM A25]; rules 5 and 8;
// GAP-MOD11-17, TRX-152) and the required-channels executor on the MOD-01 engine. The templates
// this file adds take codes N81 and N82 and synthetic keys; everything it adds is removed after.

const url = process.env.ADMIN_DATABASE_URL;
const CODES: TestTemplateCode[] = ['N81', 'N82'];

describe.skipIf(!url)('the admin template API on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const key = (part: string) => `test.api04a_${letters}.${part}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  let memberId = '';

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
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'template test' })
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
          fullName: 'Synthetic Template Admin',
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
      // A run beside the worker suite can deliver this file's rows into the inbox; the inbox rows
      // reference the templates, so they go first (P-0293).
      await tx.execute(sql`DELETE FROM inbox_items WHERE template_code IN ${CODES}`);
      await tx.execute(sql`DELETE FROM notifications WHERE template_code IN ${CODES}`);
      await tx.execute(sql`DELETE FROM notification_templates WHERE code IN ${CODES}`);
      await tx.execute(sql`DELETE FROM i18n_strings WHERE key LIKE ${`test.api04a_${letters}.%`}`);
    });

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerTemplateExecutors(access.approvalRegistry);
    editor = await makeAdmin('editor', await role('edits', ['notifications.templates']));
    decider = await makeAdmin(
      'decider',
      await role('decides', ['approvals.decide', 'notifications.templates']),
    );
    bare = await makeAdmin('bare');
    await clear();
    await withAdminTx(database, async (tx) => {
      // English title and body published; a pcm title only, so only `en` is ready.
      await tx.execute(sql`
        INSERT INTO i18n_strings (key, locale, value, is_icu, status)
        VALUES (${key('title')}, 'en', 'Title', true, 'published'),
               (${key('body')}, 'en', 'Body', true, 'published'),
               (${key('title')}, 'pcm', 'Title', true, 'published'),
               (${key('other')}, 'en', 'Other', true, 'draft')`);
      const [member] = (await tx.execute(
        sql`INSERT INTO users (email) VALUES (${`member.${run}@example.test`}) RETURNING id`,
      )) as unknown as { id: string }[];
      memberId = member?.id ?? '';
    });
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
        notificationTemplates: { repository: createTemplateRepository(database) },
      },
    });
    unwiredApp = createApp({ ...base, surfaces });
  });

  afterAll(async () => {
    await clear();
    // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(sql`DELETE FROM users WHERE id = ${memberId}::uuid`);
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
  const reason = 'a synthetic template change for the test';
  const fieldOf = async (res: Response) =>
    ((await json(res)).errors as { path: string }[] | undefined)?.[0]?.path;
  const etag = async (code: string) =>
    (await call(editor, 'GET', `/templates/${code}`)).headers.get('etag') ?? '';
  const patch = async (code: string, body: Record<string, unknown>, who = editor) =>
    call(who, 'PATCH', `/templates/${code}`, { reason, ...body }, { 'if-match': await etag(code) });
  const lastAudit = async (targetId: string) =>
    (
      await database.db
        .select({
          action: adminAuditLog.action,
          before: adminAuditLog.before,
          after: adminAuditLog.after,
        })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(desc(adminAuditLog.chainSeq))
        .limit(1)
    )[0];

  const created = {
    code: 'N81',
    category_key: 'security',
    trigger_desc: 'synthetic test template',
    channels: ['email', 'push'],
    title_key: key('title'),
    body_key: key('body'),
    deep_link: '/account/security',
    bypass_quiet_hours: true,
  };

  test('create: a member template, audited, with no required channel and an instant throttle', async () => {
    const res = await call(editor, 'POST', '/templates', { ...created, reason });
    expect(res.status).toBe(201);
    expect(res.headers.get('etag')).toBe('"1"');
    expect(await json(res)).toMatchObject({
      code: 'N81',
      channels: ['email', 'push'],
      required_channels: [],
      throttle_rule: 'instant',
      email_template: null,
      is_active: true,
      version: 1,
      locales_ready: ['en'],
      sent_7d: 0,
    });
    expect(await lastAudit('N81')).toMatchObject({
      action: 'template.create',
      before: null,
      // `code` and the keys are masked by the audit writer's name rule, as every `*code`/`*key`.
      after: { category_key: 'security', bypass_quiet_hours: true, throttle_rule: 'instant' },
    });
    const again = await call(editor, 'POST', '/templates', { ...created, reason });
    expect(again.status).toBe(409);
  });

  test('create refuses seeded codes, missing references and rule 8', async () => {
    const post = (body: Record<string, unknown>) =>
      call(editor, 'POST', '/templates', { ...created, code: 'N82', reason, ...body });
    expect(await fieldOf(await post({ code: 'N12' }))).toBe('code');
    expect(await fieldOf(await post({ title_key: key('missing') }))).toBe('title_key');
    expect(await fieldOf(await post({ body_key: key('missing') }))).toBe('body_key');
    expect(await fieldOf(await post({ category_key: 'nope' }))).toBe('category_key');
    expect(await fieldOf(await post({ category_key: 'likes' }))).toBe('bypass_quiet_hours');
    // Required channels are never set by a create: they need an approval.
    expect((await post({ required_channels: ['email'] })).status).toBe(422);
    expect((await post({ channels: ['email', 'email'] })).status).toBe(422);
    const [row] = (await database.db.execute(
      sql`SELECT 1 FROM notification_templates WHERE code = 'N82'`,
    )) as unknown as unknown[];
    expect(row).toBeUndefined();
  });

  test('list and get: paged by code, locales ready and sends of the last 7 days', async () => {
    // The unsent row is scheduled a day ahead: the worker's notifications.deliver takes queued
    // rows due now, and a run beside the worker suite would otherwise deliver it (P-0293).
    await withAdminTx(database, (tx) =>
      tx.execute(sql`
        INSERT INTO notifications (user_id, template_code, channel, locale, status, sent_at,
                                   recipient_kind, scheduled_for)
        VALUES (${memberId}::uuid, 'N81', 'email', 'en', 'sent', now(), 'member', now()),
               (${memberId}::uuid, 'N81', 'push', 'en', 'sent', now() - interval '8 days', 'member', now()),
               (${memberId}::uuid, 'N81', 'in_app', 'en', 'queued', NULL, 'member', now() + interval '1 day')`),
    );
    const first = await json(await call(editor, 'GET', '/templates?limit=25'));
    const codes = (first.items as { code: string }[]).map((t) => t.code);
    expect([codes.length, codes[0], codes[24]]).toEqual([25, 'N01', 'N25']);
    expect(first.has_more).toBe(true);
    const next = await json(
      await call(editor, 'GET', `/templates?limit=25&cursor=${first.next_cursor as string}`),
    );
    expect((next.items as { code: string }[])[0]?.code).toBe('N26');
    const bad = await call(editor, 'GET', '/templates?cursor=bm90LWEtY3Vyc29y');
    expect(await fieldOf(bad)).toBe('cursor');

    const one = await call(editor, 'GET', '/templates/N81');
    expect(one.headers.get('etag')).toBe('"1"');
    expect(await json(one)).toMatchObject({ sent_7d: 1, locales_ready: ['en'] });
    const listed = await json(await call(editor, 'GET', '/templates?limit=100'));
    expect(
      (listed.items as { code: string; sent_7d: number }[]).find((t) => t.code === 'N81'),
    ).toMatchObject({ sent_7d: 1 });
    expect((await call(editor, 'GET', '/templates/N79')).status).toBe(404);
    expect((await call(bare, 'GET', '/templates')).status).toBe(403);
    expect((await call(editor, 'GET', '/templates', undefined, {}, unwiredApp)).status).toBe(503);
  });

  test('a direct edit: If-Match, the version goes up, before and after audited', async () => {
    const res = await patch('N81', { deep_link: '/account', is_active: false });
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"2"');
    expect(await json(res)).toMatchObject({ deep_link: '/account', is_active: false, version: 2 });
    expect(await lastAudit('N81')).toMatchObject({
      action: 'template.update',
      before: { deep_link: '/account/security', is_active: true, version: 1 },
      after: { deep_link: '/account', is_active: false, version: 2 },
    });
    const stale = await call(
      editor,
      'PATCH',
      '/templates/N81',
      { reason, is_active: true },
      { 'if-match': '"1"' },
    );
    expect(stale.status).toBe(412);
    expect(
      (await call(editor, 'PATCH', '/templates/N81', { reason, is_active: true })).status,
    ).toBe(428);
    expect(await fieldOf(await patch('N81', { title_key: key('missing') }))).toBe('title_key');
    expect(await fieldOf(await patch('N81', { body_key: key('missing') }))).toBe('body_key');
    expect(
      (await patch('N81', { email_template: 'security_alert', body_key: key('body') })).status,
    ).toBe(200);
    expect((await patch('N81', { email_template: null })).status).toBe(200);
    expect(
      (
        await call(
          editor,
          'PATCH',
          '/templates/N79',
          { reason, is_active: true },
          { 'if-match': '"1"' },
        )
      ).status,
    ).toBe(404);
  });

  test('required channels: an approval alone, never mixed; rule 5 when asked and when approved', async () => {
    expect(
      await fieldOf(await patch('N81', { required_channels: ['email'], is_active: true })),
    ).toBe('required_channels');
    expect(await fieldOf(await patch('N81', {}))).toBe('');
    expect(await fieldOf(await patch('N81', { required_channels: ['sms'] }))).toBe(
      'required_channels',
    );

    const stale = await call(
      editor,
      'PATCH',
      '/templates/N81',
      { reason, required_channels: ['email'] },
      { 'if-match': '"1"' },
    );
    expect(stale.status).toBe(412);
    const asked = await patch('N81', { required_channels: ['email'] });
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    expect(await lastAudit('N81')).toMatchObject({
      action: `${REQUIRED_CHANNELS_ACTION}.request`,
    });
    const approved = await access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'template-test' },
        adminId: decider.adminId,
        sessionId: decider.sessionId,
      },
      approvalId,
      null,
    );
    expect(approved).toMatchObject({ ok: true });
    const actions = (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.approvalId, approvalId))
    ).map((row) => row.action);
    expect(actions).toContain(REQUIRED_CHANNELS_ACTION);
    const after = await json(await call(editor, 'GET', '/templates/N81'));
    expect(after).toMatchObject({ required_channels: ['email'] });

    // Rule 5 on a direct edit: a required channel cannot be dropped from the channels.
    expect(await fieldOf(await patch('N81', { channels: ['push'] }))).toBe('required_channels');
    // Rule 8 on a direct edit.
    expect((await patch('N81', { bypass_quiet_hours: false })).status).toBe(200);

    // Rule 5 again when approved: the channel went away between the request and the approval.
    const second = await patch('N81', { required_channels: ['email', 'push'] });
    expect(second.status).toBe(202);
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE notification_templates SET channels = '{email}' WHERE code = 'N81'`),
    );
    const refused = await access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'template-test' },
        adminId: decider.adminId,
        sessionId: decider.sessionId,
      },
      (await json(second)).approval_id as string,
      null,
    );
    expect(refused).toMatchObject({ ok: false });
    expect(
      (
        await call(
          editor,
          'PATCH',
          '/templates/N79',
          { reason, required_channels: [] },
          {
            'if-match': '"1"',
          },
        )
      ).status,
    ).toBe(404);
  });
});

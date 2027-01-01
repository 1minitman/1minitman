import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { maskEmail } from '@1minitman/contracts';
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
import { createRecordingSenders, SenderError, type EmailSender } from '@1minitman/messaging';
import {
  EMAIL_COPY_FIXTURE_CODES,
  EMAIL_COPY_FIXTURE_EXPECTED,
  EMAIL_COPY_FIXTURE_FALLBACK,
  EMAIL_COPY_FIXTURE_PARAMS,
  emailCopyFixture,
} from '@1minitman/messaging/testing/email-copy';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { icuProblem } from '../translations';
import { createTemplatePreview, createTemplateRepository, type LinkBases } from './index';

// MOD-11-API-04b on PostgreSQL: template preview and the e-mail test send ([ADM A25]; TRX-164;
// GAP-MOD11-19 to -21). The templates this file adds take codes N83 and N84 and synthetic keys;
// everything it adds is removed after, except the append-only audit rows.

const url = process.env.ADMIN_DATABASE_URL;
const FIXTURE = EMAIL_COPY_FIXTURE_CODES.api;
const fixture = emailCopyFixture(FIXTURE);
const CODES: TestTemplateCode[] = ['N83', 'N84', FIXTURE];

describe.skipIf(!url)('template preview and test send on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const key = (part: string) => `test.api04b_${letters}.${part}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  const recording = createRecordingSenders();
  /** P-1394: how many admin-login sessions were inside a transaction while the vendor was called. */
  const openDuringSend: number[] = [];
  const failing: EmailSender = {
    provider: 'failing',
    send: async () => {
      const [row] = await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND usename = current_user
           AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`);
      openDuringSend.push(row!.n);
      throw new SenderError('failing', 'unavailable', { status: 503 });
    },
  };
  const SITE = 'https://site.example.test';
  const CONSOLE = 'https://admin.example.test';

  interface Who {
    adminId: string;
    email: string;
    cookie: string;
  }
  let editor: Who;
  let other: Who;
  let bare: Who;
  let app: ReturnType<typeof createApp>;
  let noBaseApp: ReturnType<typeof createApp>;
  let failingApp: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const email = `${label}.${run}@1minit.com`;
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email,
          fullName: 'Synthetic Preview Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      if (permissions.length > 0) {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `t_${label}_${letters}`,
            name: `Test ${label}`,
            description: 'template preview test',
          })
          .returning({ id: adminRoles.id });
        roleIds.push(role?.id ?? '');
        for (const permissionKey of permissions) {
          await tx.insert(adminRolePermissions).values({ roleId: role?.id ?? '', permissionKey });
        }
        await tx
          .insert(adminUserRoles)
          .values({ adminId: id, roleId: role?.id ?? '', scopeKind: 'global' });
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
    return { adminId, email, cookie };
  };

  const clear = () =>
    withAdminTx(database, async (tx) => {
      await tx.execute(sql`DELETE FROM notification_templates WHERE code IN ${CODES}`);
      await tx.execute(sql`DELETE FROM i18n_strings WHERE key LIKE ${`test.api04b_${letters}.%`}`);
      await tx.execute(sql`DELETE FROM i18n_strings
        WHERE key IN ${Object.values(fixture.strings).map((string) => string.key)}`);
    });

  const icuCheck = (value: string) => {
    const problem = icuProblem(value);
    return problem?.code === 'icu_syntax'
      ? { message: problem.message, line: problem.line, column: problem.column }
      : null;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    editor = await makeAdmin('editor', ['notifications.templates']);
    other = await makeAdmin('other', ['notifications.templates']);
    bare = await makeAdmin('bare', []);
    await clear();
    await withAdminTx(database, async (tx) => {
      // en has everything; pcm has its own title and no body (the body falls back to en); fr has
      // a plural body (GAP-MOD11-19) and no title. `badtitle` is not valid ICU.
      await tx.execute(sql`
        INSERT INTO i18n_strings (key, locale, value, is_icu, status)
        VALUES (${key('title')}, 'en', 'Hello {name}', true, 'published'),
               (${key('title')}, 'pcm', 'How far {name}', true, 'published'),
               (${key('body')}, 'en', 'Your code is {code}. Open {link}', true, 'published'),
               (${key('body')}, 'fr', '{count, plural, one {# code} other {# codes}}', true, 'published'),
               (${key('body')}, 'pcm', 'Draft only', true, 'draft'),
               (${key('badtitle')}, 'en', 'Hello {name', true, 'published')`);
      await tx.execute(sql`
        INSERT INTO notification_templates (code, category_key, channels, required_channels,
               trigger_desc, title_key, body_key, deep_link, throttle_rule)
        VALUES ('N83', 'security', '{email,sms,push,in_app}', '{}', 'synthetic preview test',
                ${key('title')}, ${key('body')}, '/invite/:token', 'instant'),
               ('N84', 'security', '{push}', '{}', 'synthetic preview test',
                ${key('badtitle')}, ${key('body')}, 'none', 'instant')`);
      // The template whose e-mail must match delivery's (P-0285): the shared fixture's copy.
      for (const string of Object.values(fixture.strings)) {
        await tx.execute(sql`
          INSERT INTO i18n_strings (key, locale, value, is_icu, status)
          VALUES (${string.key}, 'en', ${string.value}, true, 'published')`);
      }
      await tx.execute(sql`
        INSERT INTO notification_templates (code, category_key, channels, required_channels,
               trigger_desc, title_key, body_key, deep_link, throttle_rule)
        VALUES (${FIXTURE}, 'security', '{email,push}', '{}', 'synthetic e-mail copy test',
                ${fixture.titleKey}, ${fixture.bodyKey}, 'none', 'instant')`);
    });
    const base = testAppDeps();
    const surfaces = {
      ...base.surfaces,
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: { readMe: access.readMe, approvals: access.approvals },
    };
    const wired = (email: EmailSender, links: LinkBases) =>
      createApp({
        ...base,
        surfaces: {
          ...surfaces,
          notificationTemplates: {
            repository: createTemplateRepository(database),
            preview: createTemplatePreview({ database, email, links, icuCheck }),
          },
        },
      });
    app = wired(recording.email, { site: SITE, console: CONSOLE });
    noBaseApp = wired(recording.email, { site: undefined, console: '' });
    failingApp = wired(failing, { site: SITE, console: CONSOLE });
    unwiredApp = createApp({ ...base, surfaces });
  });

  afterAll(async () => {
    await clear();
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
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
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    target = app,
  ) =>
    target.request(`/admin/v1/templates${path}`, {
      method: 'POST',
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
  const fieldOf = async (res: Response) =>
    ((await json(res)).errors as { path: string }[] | undefined)?.[0]?.path;
  const reason = 'a synthetic test send for the preview test';
  const params = { name: 'Ada', code: '123456', token: 't 1', count: '2' };
  const audits = async (code: string) =>
    database.db
      .select({ action: adminAuditLog.action, after: adminAuditLog.after })
      .from(adminAuditLog)
      // Audit rows are permanent: count only this run's admins'.
      .where(and(eq(adminAuditLog.targetId, code), inArray(adminAuditLog.adminId, admins)));

  type Item = {
    locale: string;
    channel: string;
    title: Record<string, unknown> | null;
    body: Record<string, unknown>;
    sms_segments: number | null;
  };
  const itemsOf = async (res: Response) => (await json(res)).items as Item[];
  const find = (items: Item[], locale: string, channel: string) =>
    items.find((item) => item.locale === locale && item.channel === channel)!;

  test('preview: every locale and channel of the template, as delivery renders it, unaudited', async () => {
    const res = await call(editor, '/N83/preview', { params });
    expect(res.status).toBe(200);
    const items = await itemsOf(res);
    expect(items.map((item) => `${item.locale}:${item.channel}`)).toEqual(
      ['en', 'pcm', 'fr'].flatMap((locale) =>
        ['email', 'sms', 'push', 'in_app'].map((channel) => `${locale}:${channel}`),
      ),
    );
    const body = {
      text: `Your code is 123456. Open ${SITE}/invite/t%201`,
      copy_locale: 'en',
      problem: null,
    };
    expect(find(items, 'en', 'email')).toEqual({
      locale: 'en',
      channel: 'email',
      title: { text: 'Hello Ada', copy_locale: 'en', problem: null },
      body,
      sms_segments: null,
    });
    // An SMS is its body alone, with its segment count.
    expect(find(items, 'en', 'sms')).toMatchObject({ title: null, body, sms_segments: 1 });
    // pcm: its own title; the body falls back to en, since pcm's is only a draft (rule 14).
    expect(find(items, 'pcm', 'push')).toMatchObject({
      title: { text: 'How far Ada', copy_locale: 'pcm' },
      body: { copy_locale: 'en' },
    });
    // fr: the plural body renders with French plural rules (GAP-MOD11-19, P-0337).
    expect(find(items, 'fr', 'sms')).toEqual({
      locale: 'fr',
      channel: 'sms',
      title: null,
      body: { text: '2 codes', copy_locale: 'fr', problem: null },
      sms_segments: 1,
    });
    expect(await audits('N83')).toEqual([]);
  });

  test('preview: missing values, the link bases, invalid ICU and a subset', async () => {
    const only = { locales: ['en'], channels: ['email'] };
    const missing = await itemsOf(await call(editor, '/N83/preview', { ...only, params: {} }));
    expect(missing).toEqual([
      {
        locale: 'en',
        channel: 'email',
        title: { text: null, copy_locale: 'en', problem: { code: 'missing_value', name: 'name' } },
        // The link's path needs `token` before the body can use it.
        body: { text: null, copy_locale: 'en', problem: { code: 'missing_value', name: 'token' } },
        sms_segments: null,
      },
    ]);
    const noBase = await itemsOf(
      await call(editor, '/N83/preview', { ...only, params }, {}, noBaseApp),
    );
    expect(noBase[0]).toMatchObject({
      title: { text: 'Hello Ada' },
      body: { text: null, problem: { code: 'link_base_missing' } },
    });
    // A sample `link` does not stand in for a base, as delivery builds the link over it.
    const sample = await itemsOf(
      await call(
        editor,
        '/N83/preview',
        { ...only, params: { ...params, link: 'x' } },
        {},
        noBaseApp,
      ),
    );
    expect(sample[0]?.body).toMatchObject({ problem: { code: 'link_base_missing' } });
    const admin = await itemsOf(
      await call(editor, '/N83/preview', { ...only, params, recipient_kind: 'admin' }),
    );
    expect(admin[0]?.body.text).toBe(`Your code is 123456. Open ${CONSOLE}/invite/t%201`);
    const syntax = await itemsOf(
      await call(editor, '/N84/preview', { locales: ['en'], params: { name: 'Ada' } }),
    );
    expect(syntax[0]?.title).toEqual({
      text: null,
      copy_locale: 'en',
      problem: {
        code: 'icu_syntax',
        message: expect.stringContaining('line 1'),
        line: 1,
        column: expect.any(Number),
      },
    });
    // No published copy at all for pcm's push title on N84: it falls back to en; nothing for fr
    // or pcm of a key with no rows is `copy_missing`.
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`UPDATE notification_templates SET title_key = ${key('none')} WHERE code = 'N84'`,
      ),
    );
    const none = await itemsOf(await call(editor, '/N84/preview', { locales: ['pcm'], params }));
    expect(none[0]?.title).toEqual({
      text: null,
      copy_locale: null,
      problem: { code: 'copy_missing' },
    });
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`UPDATE notification_templates SET title_key = ${key('badtitle')} WHERE code = 'N84'`,
      ),
    );
  });

  test('preview: refusals', async () => {
    const whatsapp = await call(editor, '/N83/preview', { params, channels: ['whatsapp'] });
    expect([whatsapp.status, await fieldOf(whatsapp)]).toEqual([422, 'channels']);
    expect((await call(editor, '/N79/preview', { params })).status).toBe(404);
    expect((await call(editor, '/X1/preview', { params })).status).toBe(422);
    expect((await call(editor, '/N83/preview', { params, extra: 1 })).status).toBe(422);
    expect((await call(editor, '/N83/preview', { params: { 'bad name': 'x' } })).status).toBe(422);
    expect((await call(bare, '/N83/preview', { params })).status).toBe(403);
    expect((await call(editor, '/N83/preview', { params }, {}, unwiredApp)).status).toBe(503);
  });

  test('rule 19: test send: to the caller only, "[TEST]" subject, audited with the masked address', async () => {
    const before = recording.emails.length;
    const res = await call(editor, '/N83/test-send', { locale: 'en', params, reason });
    expect(res.status).toBe(202);
    expect(await json(res)).toEqual({
      sent_to: maskEmail(editor.email),
      subject: '[TEST] Hello Ada',
    });
    expect(recording.emails.slice(before)).toEqual([
      {
        to: editor.email,
        subject: '[TEST] Hello Ada',
        text: `Your code is 123456. Open ${SITE}/invite/t%201`,
      },
    ]);
    const rows = await audits('N83');
    expect(rows.map((row) => row.action)).toEqual(['template.test_send']);
    expect(rows[0]?.after).toEqual({
      locale: 'en',
      channel: 'email',
      sent_to: maskEmail(editor.email),
    });
    // Another admin's send goes to that admin: the session decides, never the request.
    await call(other, '/N83/test-send', { locale: 'en', params, reason });
    expect(recording.emails.at(-1)?.to).toBe(other.email);
  });

  test("e-mail copy: preview and test send use the template's e-mail pair, as delivery does (P-0285)", async () => {
    const preview = await itemsOf(
      await call(editor, `/${FIXTURE}/preview`, {
        params: EMAIL_COPY_FIXTURE_PARAMS,
        locales: ['en'],
      }),
    );
    const mail = find(preview, 'en', 'email');
    expect({ subject: mail.title?.text, text: mail.body.text }).toEqual(
      EMAIL_COPY_FIXTURE_EXPECTED,
    );
    // Push keeps the title and body.
    expect(find(preview, 'en', 'push').title?.text).toBe(EMAIL_COPY_FIXTURE_FALLBACK.subject);

    const before = recording.emails.length;
    const sent = await call(editor, `/${FIXTURE}/test-send`, {
      locale: 'en',
      params: EMAIL_COPY_FIXTURE_PARAMS,
      reason,
    });
    expect(sent.status).toBe(202);
    expect(recording.emails.slice(before)).toEqual([
      {
        to: editor.email,
        subject: `[TEST] ${EMAIL_COPY_FIXTURE_EXPECTED.subject}`,
        text: EMAIL_COPY_FIXTURE_EXPECTED.text,
      },
    ]);

    // With half the pair unpublished, both fall back to the title and body.
    const setBody = (status: string) =>
      withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE i18n_strings SET status = ${status}
                        WHERE key = ${fixture.strings.emailBody.key} AND locale = 'en'`),
      );
    await setBody('draft');
    try {
      const half = await itemsOf(
        await call(editor, `/${FIXTURE}/preview`, {
          params: EMAIL_COPY_FIXTURE_PARAMS,
          locales: ['en'],
        }),
      );
      const fallback = find(half, 'en', 'email');
      expect({ subject: fallback.title?.text, text: fallback.body.text }).toEqual(
        EMAIL_COPY_FIXTURE_FALLBACK,
      );
    } finally {
      await setBody('published');
    }
  });

  test('test send: no body field or header changes the recipient', async () => {
    const before = recording.emails.length;
    for (const field of ['to', 'email', 'recipient', 'address']) {
      const res = await call(editor, '/N83/test-send', {
        locale: 'en',
        params,
        reason,
        [field]: 'someone.else@example.test',
      });
      expect(res.status).toBe(422);
    }
    expect(recording.emails.length).toBe(before);
    const res = await call(
      editor,
      '/N83/test-send',
      { locale: 'en', params: { ...params, email: 'someone.else@example.test' }, reason },
      {
        to: 'someone.else@example.test',
        'x-recipient': 'someone.else@example.test',
        'x-admin-email': 'someone.else@example.test',
        'x-forwarded-email': 'someone.else@example.test',
      },
    );
    expect(res.status).toBe(202);
    expect(recording.emails.slice(before).map((mail) => mail.to)).toEqual([editor.email]);
  });

  test('test send: the reason is required, and every refusal sends and audits nothing', async () => {
    const before = recording.emails.length;
    const audited = (await audits('N83')).length;
    const noReason = await call(editor, '/N83/test-send', { locale: 'en', params });
    expect([noReason.status, await fieldOf(noReason)]).toEqual([422, 'reason']);
    const short = await call(editor, '/N83/test-send', { locale: 'en', params, reason: 'x' });
    expect([short.status, await fieldOf(short)]).toEqual([422, 'reason']);
    const missing = await call(editor, '/N83/test-send', { locale: 'en', params: {}, reason });
    expect([missing.status, await fieldOf(missing)]).toEqual([422, 'params.name']);
    const { count: _count, ...noCount } = params;
    const plural = await call(editor, '/N83/test-send', { locale: 'fr', params: noCount, reason });
    expect([plural.status, await fieldOf(plural)]).toEqual([422, 'params.count']);
    const noEmail = await call(editor, '/N84/test-send', { locale: 'en', params, reason });
    // Since P-1423 the request names the channel, so a template not sent by it is refused there.
    expect([noEmail.status, await fieldOf(noEmail)]).toEqual([422, 'channel']);
    const noBase = await call(
      editor,
      '/N83/test-send',
      { locale: 'en', params, reason },
      {},
      noBaseApp,
    );
    expect([noBase.status, await fieldOf(noBase)]).toEqual([422, 'body']);
    const failed = await call(
      editor,
      '/N83/test-send',
      { locale: 'en', params, reason },
      {},
      failingApp,
    );
    expect([failed.status, (await json(failed)).reason]).toEqual([502, 'provider_error']);
    // P-1394 (TRX-1169): the audit committed before the vendor was called, with no transaction
    // open during the call; the failure is a second row, not a rollback of the first.
    expect(openDuringSend.at(-1)).toBe(0);
    const afterFailure = (await audits('N83')).map((row) => row.action);
    expect(afterFailure.length).toBe(audited + 2);
    expect(afterFailure.filter((a) => a === 'template.test_send_failed')).toHaveLength(1);
    expect((await call(editor, '/N79/test-send', { locale: 'en', params, reason })).status).toBe(
      404,
    );
    expect((await call(bare, '/N83/test-send', { locale: 'en', params, reason })).status).toBe(403);
    expect(
      (await call(editor, '/N83/test-send', { locale: 'en', params, reason }, {}, unwiredApp))
        .status,
    ).toBe(503);
    expect(recording.emails.length).toBe(before);
    // Every other refusal wrote nothing: only the failed send's two rows were added.
    expect((await audits('N83')).length).toBe(audited + 2);
  });
});

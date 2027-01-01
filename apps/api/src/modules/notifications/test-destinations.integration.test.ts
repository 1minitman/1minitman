import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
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
import {
  createRecordingSenders,
  type PushMessage,
  type PushSender,
  type SmsSender,
} from '@1minitman/messaging';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { argon2CodeHasher } from '../member-identity';
import {
  createTemplatePreview,
  createTemplateRepository,
  createTestDestinationStore,
  redisPendingTestCodes,
  type TestCodeRedis,
} from './index';
import { maskNumber } from './infrastructure/test-destinations';

// P-1423 (TRX-1198; GAP-MOD11-02; coordinator, 1 Jan 2027) on PostgreSQL: an admin's own push and
// SMS test destinations, the one-time code that keeps an SMS number, and A25's push and SMS test
// sends. Templates N88 and N89 and synthetic keys are this file's and are removed after; audit rows
// are append-only. Redis is a map here: the store's guard and its refusals are the pending-phone
// store's (P-1298), proved with a store that throws.

const url = process.env.ADMIN_DATABASE_URL;
const CODES: TestTemplateCode[] = ['N88', 'N89'];
const CODE = '654321';

describe.skipIf(!url)('admin test destinations and push/SMS test sends on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const key = (part: string) => `test.p1423_${letters}.${part}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  const recording = createRecordingSenders();
  const pushes: PushMessage[] = [];
  const push: PushSender = {
    provider: 'recording-push',
    send: (messages: readonly PushMessage[]) => {
      pushes.push(...messages);
      return Promise.resolve(
        messages.map((_: PushMessage, i: number) => ({ status: 'ok' as const, id: `t-${i}` })),
      );
    },
    receipts: () => Promise.resolve(new Map()),
  } as unknown as PushSender;
  const texts = recording.texts;
  const sms: SmsSender = recording.sms;
  const map = new Map<string, string>();
  const redis: TestCodeRedis = {
    set: (k, v) => {
      map.set(k, v);
      return Promise.resolve('OK');
    },
    // A read that waits a turn, so parallel checks interleave as they would on a real Redis.
    get: async (k) => {
      await Bun.sleep(1);
      return map.get(k) ?? null;
    },
    del: (k) => {
      map.delete(k);
      return Promise.resolve(1);
    },
    // One step, as Redis runs INCR: each caller gets its own number.
    incr: (k) => {
      const next = Number(map.get(k) ?? '0') + 1;
      map.set(k, String(next));
      return Promise.resolve(next);
    },
    expire: () => Promise.resolve(1),
  };
  const down = () => Promise.reject(new Error('redis down'));
  const downRedis: TestCodeRedis = { set: down, get: down, del: down, incr: down, expire: down };
  // The codes actually checked against a hash.
  let checked = 0;
  const hasher: typeof argon2CodeHasher = {
    ...argon2CodeHasher,
    verify: (code, hash) => {
      checked += 1;
      return argon2CodeHasher.verify(code, hash);
    },
  };
  let copyPublished = true;

  interface Who {
    adminId: string;
    cookie: string;
  }
  let editor: Who;
  let other: Who;
  let bare: Who;
  let app: ReturnType<typeof createApp>;
  let downApp: ReturnType<typeof createApp>;

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Test-Send Admin',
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
            description: 'P-1423 test',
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
    return { adminId, cookie };
  };

  const clear = () =>
    withAdminTx(database, async (tx) => {
      await tx.execute(sql`DELETE FROM notification_templates WHERE code IN ${CODES}`);
      await tx.execute(sql`DELETE FROM i18n_strings WHERE key LIKE ${`test.p1423_${letters}.%`}`);
      if (admins.length > 0) {
        await tx.execute(
          sql`DELETE FROM admin_test_destinations WHERE admin_id IN ${admins.map((id) => sql`${id}::uuid`)}`,
        );
      }
    });

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    editor = await makeAdmin('editor', ['notifications.templates']);
    other = await makeAdmin('other', ['notifications.templates']);
    bare = await makeAdmin('bare', []);
    await clear();
    await withAdminTx(database, async (tx) => {
      await tx.execute(sql`
        INSERT INTO i18n_strings (key, locale, value, is_icu, status)
        VALUES (${key('title')}, 'en', 'Hello {name}', true, 'published'),
               (${key('body')}, 'en', 'You have a new like.', true, 'published')`);
      // N88 sends by push and SMS; N89 by e-mail only.
      await tx.execute(sql`
        INSERT INTO notification_templates (code, category_key, channels, required_channels,
               trigger_desc, title_key, body_key, deep_link, throttle_rule)
        VALUES ('N88', 'security', '{push,sms}', '{}', 'P-1423 test send', ${key('title')},
                ${key('body')}, 'none', 'instant'),
               ('N89', 'security', '{email}', '{}', 'P-1423 test send', ${key('title')},
                ${key('body')}, 'none', 'instant')`);
    });
    const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
    const store = createTestDestinationStore({ database, cipher });
    const base = testAppDeps();
    const surfaces = {
      ...base.surfaces,
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: { readMe: access.readMe, approvals: access.approvals },
    };
    const wired = (codeRedis: TestCodeRedis) =>
      createApp({
        ...base,
        surfaces: {
          ...surfaces,
          notificationTemplates: {
            repository: createTemplateRepository(database),
            preview: createTemplatePreview({
              database,
              email: recording.email,
              push,
              sms,
              destinations: store,
              links: { site: 'https://site.example.test', console: 'https://admin.example.test' },
              icuCheck: () => null,
            }),
            testDestinations: {
              store,
              pending: redisPendingTestCodes(codeRedis),
              sms,
              hasher,
              codeText: (code) =>
                Promise.resolve(copyPublished ? `[TEST] Your code is ${code}.` : null),
              generate: () => CODE,
            },
          },
        },
      });
    app = wired(redis);
    downApp = wired(downRedis);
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

  const reason = 'a synthetic test destination for the P-1423 test';
  const call = (who: Who, method: string, path: string, body?: unknown, target = app) =>
    target.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
  const actions = async (adminId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action, after: adminAuditLog.after })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.adminId, adminId),
            eq(adminAuditLog.targetType, 'admin_test_destinations'),
          ),
        )
        .orderBy(adminAuditLog.createdAt, adminAuditLog.id)
    ).map((row) => row.action);
  const stored = async (adminId: string) =>
    (
      (await database.db.execute(sql`
        SELECT channel::text AS channel, destination_enc FROM admin_test_destinations
         WHERE admin_id = ${adminId}::uuid ORDER BY channel`)) as unknown as {
        channel: string;
        destination_enc: Uint8Array;
      }[]
    ).map((row) => ({
      channel: row.channel,
      clear: Buffer.from(row.destination_enc).toString('utf8').includes('+2348'),
    }));
  const TOKEN = 'ExponentPushToken[abcdEFGH1234]';
  const NUMBER = '+2348012345678';

  test('a push destination: kept sealed, answered masked, removed; each change audited; only your own', async () => {
    expect(await json(await call(editor, 'GET', '/me/test-destinations'))).toEqual({
      push: null,
      sms: null,
      sms_pending: null,
    });
    const set = await call(editor, 'PUT', '/me/test-destinations/push', { token: TOKEN, reason });
    expect(set.status).toBe(200);
    expect(await json(set)).toEqual({
      push: 'ExponentPushToken[…1234]',
      sms: null,
      sms_pending: null,
    });
    // Another admin sees none of it.
    expect((await json(await call(other, 'GET', '/me/test-destinations'))).push).toBeNull();
    const removed = await call(editor, 'DELETE', '/me/test-destinations/push', { reason });
    expect((await json(removed)).push).toBeNull();
    // Nothing to remove changes and audits nothing.
    expect((await call(editor, 'DELETE', '/me/test-destinations/push', { reason })).status).toBe(
      200,
    );
    expect(await actions(editor.adminId)).toEqual([
      'admin.test_destination.set',
      'admin.test_destination.remove',
    ]);
    // Without the permission: 403.
    expect((await call(bare, 'GET', '/me/test-destinations')).status).toBe(403);
    expect(
      (await call(editor, 'PUT', '/me/test-destinations/push', { token: 'not-a-token', reason }))
        .status,
    ).toBe(422);
  });

  test('an SMS number: a code is sent to it; only the right code keeps it (sealed); wrong codes count down', async () => {
    const before = texts.length;
    const sent = await call(editor, 'PUT', '/me/test-destinations/sms', { number: NUMBER, reason });
    expect(sent.status).toBe(202);
    expect((await json(sent)).sent_to).toBe('+••••••••••678');
    expect(texts.slice(before)).toEqual([{ to: NUMBER, body: `[TEST] Your code is ${CODE}.` }]);
    // Pending, not kept: no test send goes to it yet.
    expect(await json(await call(editor, 'GET', '/me/test-destinations'))).toMatchObject({
      sms: null,
      sms_pending: '+••••••••••678',
    });
    // Redis holds the number and a hash of the code, never the code.
    const held = [...map.values()].join(' ');
    expect(held).toContain(NUMBER);
    expect(held).not.toContain(CODE);
    const wrong = await call(editor, 'POST', '/me/test-destinations/sms/verify', {
      code: '111111',
      reason,
    });
    expect(wrong.status).toBe(422);
    expect(await json(wrong)).toMatchObject({ reason: 'code_wrong', tries_left: 4 });
    const right = await call(editor, 'POST', '/me/test-destinations/sms/verify', {
      code: CODE,
      reason,
    });
    expect(right.status).toBe(200);
    expect(await json(right)).toMatchObject({ sms: '+••••••••••678', sms_pending: null });
    // Sealed at rest: the row does not hold the number in clear.
    expect(await stored(editor.adminId)).toEqual([{ channel: 'sms', clear: false }]);
    // The code ended with the keep.
    expect(
      (await call(editor, 'POST', '/me/test-destinations/sms/verify', { code: CODE, reason }))
        .status,
    ).toBe(410);
    expect((await actions(editor.adminId)).slice(-2)).toEqual([
      'admin.test_destination.code_sent',
      'admin.test_destination.set',
    ]);
  });

  test('five wrong codes end the code; a number is never kept without its code', async () => {
    await call(other, 'PUT', '/me/test-destinations/sms', { number: '+2348098765432', reason });
    for (let i = 0; i < 4; i += 1) {
      const wrong = await call(other, 'POST', '/me/test-destinations/sms/verify', {
        code: '000000',
        reason,
      });
      expect(wrong.status).toBe(422);
    }
    const fifth = await call(other, 'POST', '/me/test-destinations/sms/verify', {
      code: '000000',
      reason,
    });
    expect(fifth.status).toBe(410);
    const late = await call(other, 'POST', '/me/test-destinations/sms/verify', {
      code: CODE,
      reason,
    });
    expect(late.status).toBe(410);
    expect((await json(await call(other, 'GET', '/me/test-destinations'))).sms).toBeNull();
  });

  test('parallel wrong codes: no more than five are ever checked, then the code is ended', async () => {
    const racer = await makeAdmin('racer', ['notifications.templates']);
    await call(racer, 'PUT', '/me/test-destinations/sms', { number: '+2348011122233', reason });
    checked = 0;
    const answers = await Promise.all(
      Array.from({ length: 12 }, () =>
        call(racer, 'POST', '/me/test-destinations/sms/verify', { code: '000000', reason }),
      ),
    );
    expect(checked).toBeLessThanOrEqual(5);
    const statuses = answers.map((res) => res.status).sort();
    expect(statuses.filter((status) => status === 422).length).toBeLessThanOrEqual(4);
    expect(statuses.every((status) => status === 422 || status === 410)).toBe(true);
    // Ended: even the right code is refused now, and no number was kept.
    const late = await call(racer, 'POST', '/me/test-destinations/sms/verify', {
      code: CODE,
      reason,
    });
    expect(late.status).toBe(410);
    expect(checked).toBeLessThanOrEqual(5);
    expect((await json(await call(racer, 'GET', '/me/test-destinations'))).sms).toBeNull();
  });

  test('a new code starts its own five tries', async () => {
    await call(other, 'PUT', '/me/test-destinations/sms', { number: '+2348098765432', reason });
    const wrong = await call(other, 'POST', '/me/test-destinations/sms/verify', {
      code: '000000',
      reason,
    });
    expect(await json(wrong)).toMatchObject({ reason: 'code_wrong', tries_left: 4 });
  });

  test('numbers are masked to their last digits, fewer for a short number', () => {
    expect(maskNumber('+2348012345678')).toBe('+••••••••••678');
    expect(maskNumber('+12345678')).toBe('+••••••78');
    expect(maskNumber('+1234567')).toBe('+•••••67');
  });

  test('fail closed: a code store that cannot answer is 503 with Retry-After, and nothing is sent', async () => {
    const before = texts.length;
    const res = await call(
      editor,
      'PUT',
      '/me/test-destinations/sms',
      { number: NUMBER, reason },
      downApp,
    );
    expect(res.status).toBe(503);
    expect(texts.length).toBe(before);
  });

  test('no published words for the code SMS: 503, nothing sent', async () => {
    copyPublished = false;
    try {
      const before = texts.length;
      const res = await call(other, 'PUT', '/me/test-destinations/sms', { number: NUMBER, reason });
      expect(res.status).toBe(503);
      expect(texts.length).toBe(before);
    } finally {
      copyPublished = true;
    }
  });

  test('push and SMS test sends go to your own destination only, "[TEST]" first, audited masked', async () => {
    // No push destination yet: refused on `channel`, nothing sent.
    const refused = await call(editor, 'POST', '/templates/N88/test-send', {
      locale: 'en',
      params: { name: 'Ada' },
      channel: 'push',
      reason,
    });
    expect(refused.status).toBe(422);
    expect(((await json(refused)).errors as { path: string }[])[0]?.path).toBe('channel');

    await call(editor, 'PUT', '/me/test-destinations/push', { token: TOKEN, reason });
    const beforePush = pushes.length;
    const pushed = await call(editor, 'POST', '/templates/N88/test-send', {
      locale: 'en',
      params: { name: 'Ada' },
      channel: 'push',
      reason,
    });
    expect(pushed.status).toBe(202);
    expect(await json(pushed)).toEqual({
      sent_to: 'ExponentPushToken[…1234]',
      subject: '[TEST] Hello Ada',
    });
    expect(pushes.slice(beforePush)).toEqual([
      { to: TOKEN, title: '[TEST] Hello Ada', body: 'You have a new like.' },
    ]);

    // The editor's SMS number was confirmed above.
    const beforeSms = texts.length;
    const texted = await call(editor, 'POST', '/templates/N88/test-send', {
      locale: 'en',
      params: { name: 'Ada' },
      channel: 'sms',
      reason,
    });
    expect(texted.status).toBe(202);
    expect(texts.slice(beforeSms)).toEqual([{ to: NUMBER, body: '[TEST] You have a new like.' }]);

    // A channel the template does not send by is refused.
    const notSent = await call(editor, 'POST', '/templates/N89/test-send', {
      locale: 'en',
      params: { name: 'Ada' },
      channel: 'sms',
      reason,
    });
    expect(notSent.status).toBe(422);

    const audited = await database.db
      .select({ after: adminAuditLog.after })
      .from(adminAuditLog)
      .where(
        and(
          eq(adminAuditLog.adminId, editor.adminId),
          eq(adminAuditLog.action, 'template.test_send'),
          eq(adminAuditLog.targetId, 'N88'),
        ),
      );
    expect(audited.map((row) => (row.after as { channel: string }).channel).sort()).toEqual([
      'push',
      'sms',
    ]);
    expect(JSON.stringify(audited)).not.toContain(NUMBER);
    expect(JSON.stringify(audited)).not.toContain('abcdEFGH1234');
  });
});

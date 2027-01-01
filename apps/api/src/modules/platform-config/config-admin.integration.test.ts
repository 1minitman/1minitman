import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, outsideTransaction, withAdminTx, type Database } from '@1minitman/db';
import { TEST_STORE_URL_PREFIX, withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminNotifications,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createLogger } from '../../platform/logger';
import { testAppDeps } from '../../platform/observability/test-support';
import type { AdminEventInput } from '../../platform/realtime';
import {
  createAdminAccess,
  createApprovalEngine,
  createApprovalRegistry,
  type AdminAccess,
} from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  configChangedEvent,
  CONFIG_CHANGED_EVENT,
  createConfigAdminRepository,
  createPlatformConfig,
  createPostgresConfigSource,
  createPostgresSiteConfigSource,
  createSiteConfig,
  FLAG_KILL_NOTIFICATION,
  registerConfigExecutors,
  remoteUpdateExecutor,
  type ConfigCache,
} from './index';

// MOD-02-API-05 on PostgreSQL: the admin config endpoints (rules 4–11; GAP-MOD02-18 to
// GAP-MOD02-22, TRX-133), the approval executors on the MOD-01 engine, and the production-mode
// check of rule 5: the database refuses an unapproved flag or remote-config write and accepts
// the approved one. Rows this file creates carry the run id and are removed afterwards; the four
// rule-4 keys it touches are only read. `site.help_cache_limit` (TRX-170) is changed through an
// approval and put back to its seeded 50 in the same test.

const url = process.env.ADMIN_DATABASE_URL;
// Keys come from migrations and the admin login only updates a value (migration 0095): the test
// keys are added and removed as the owner, and rule 6's direct permission_key change, which no
// admin route makes, is proved on the owner login under the same four-eyes trigger.
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)('the admin config API on PostgreSQL', () => {
  let database: Database;
  let production: Database;
  let owner: Database;
  let ownerProduction: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const flagKey = `test.cfg_${run}`;
  const killKey = `test.kill_${run}`;
  const remoteKey = `test.cfg_${run}_int`;
  const sanctionsKey = `test.cfg_${run}_ladder`;
  const prodKey = `test.cfg_${run}_prod`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  const events: { adminId: string; type: string }[] = [];
  let cacheDrops = 0;
  // config.changed events, by admin (GAP-MOD02-34).
  const news: { adminId: string; event: AdminEventInput }[] = [];
  let memberId = '';
  const versionIds: string[] = [];
  const windowIds: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let editor: Who;
  let decider: Who;
  let superAdmin: Who;
  let bare: Who;

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `g_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'config test role',
        })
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
          fullName: 'Synthetic Config Admin',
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
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'config-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    // The same login, with app.env = 'production' in every transaction: the four-eyes trigger on.
    production = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'production', max: 2 });
    owner = createDatabase({ url: ownerUrl ?? '', surface: 'admin', appEnv: 'local', max: 1 });
    ownerProduction = createDatabase({
      url: ownerUrl ?? '',
      surface: 'admin',
      appEnv: 'production',
      max: 1,
    });
    access = createAdminAccess({ appEnv: 'local', database });
    registerConfigExecutors(access.approvalRegistry, (adminId, event) => {
      news.push({ adminId, event });
      return Promise.resolve();
    });
    const all = [
      'config.flags',
      'config.remote',
      'config.app_versions',
      'config.maintenance',
      'sanctions.manage',
    ];
    editor = await makeAdmin('editor', await role('edits', all));
    decider = await makeAdmin('decider', await role('decides', ['approvals.decide', ...all]));
    const [superRole] = await database.db
      .select({ id: adminRoles.id })
      .from(adminRoles)
      .where(eq(adminRoles.key, 'super_admin'));
    superAdmin = await makeAdmin('super', superRole?.id);
    bare = await makeAdmin('bare');
    await withAdminTx(owner, (tx) =>
      tx.execute(sql`
        INSERT INTO remote_config (key, value, value_type, description, is_public, permission_key,
                                   min_value, max_value)
        VALUES (${remoteKey}, '5', 'int', 'config test key', false, 'config.remote', 1, 10),
               (${sanctionsKey}, '{"steps":1}', 'json', 'config test key', false,
                'sanctions.manage', NULL, NULL),
               (${prodKey}, '1', 'int', 'config test key', false, 'config.remote', NULL, NULL)`),
    );
    await withAdminTx(database, async (tx) => {
      const [member] = (await tx.execute(
        sql`INSERT INTO users (email, first_name)
              VALUES (${`test.${run}@example.test`}, 'Test') RETURNING id`,
      )) as unknown as { id: string }[];
      memberId = member?.id ?? '';
      // Devices for the preview: two on 1.0.0, one on 1.2.0, one stale, one revoked.
      const device = (version: string, seen: string, revoked = false) =>
        sql`(${memberId}::uuid, decode(md5(${crypto.randomUUID()}) || md5(${run}), 'hex'),
             'ios'::platform_t, ${version}, ${seen}::timestamptz,
             ${revoked ? sql`now()` : sql`NULL`})`;
      await tx.execute(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform, app_version, last_seen_at,
                             revoked_at)
        VALUES ${sql.join(
          [
            device('1.0.0', new Date().toISOString()),
            device('1.0.0', new Date().toISOString()),
            device('1.2.0', new Date().toISOString()),
            device('0.1.0', new Date(Date.now() - 40 * 86_400_000).toISOString()),
            device('0.1.0', new Date().toISOString(), true),
          ],
          sql`, `,
        )}`);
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
        configAdmin: {
          repository: createConfigAdminRepository(database),
          dropFlagCache: () => {
            cacheDrops += 1;
            return Promise.resolve();
          },
        },
        realtime: {
          ...base.surfaces.realtime,
          adminStream: {
            ...base.surfaces.realtime.adminStream,
            publishToAdmin: (adminId, event) => {
              events.push({ adminId, type: event.type });
              return Promise.resolve();
            },
          },
        },
      },
    });
    unwiredApp = createApp({ ...base, surfaces });
  });

  afterAll(async () => {
    // A cascading delete of users takes the shared-tables lock, so it waits for the worker's
    // partition DDL instead of deadlocking with it (40P01; test-env.ts).
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(sql`DELETE FROM feature_flags WHERE key LIKE ${`test.%${run}%`}`);
          if (versionIds.length > 0) {
            await tx.execute(sql`DELETE FROM app_versions WHERE id IN ${versionIds}`);
          }
          await tx.execute(
            sql`DELETE FROM maintenance_windows WHERE message_key = ${`test.maintenance_${letters}`}`,
          );
          await tx.execute(sql`DELETE FROM users WHERE id = ${memberId}::uuid`);
          await tx.delete(adminNotifications).where(inArray(adminNotifications.adminId, admins));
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
    await withAdminTx(owner, async (tx) => {
      await tx.execute(sql`DELETE FROM remote_config WHERE key LIKE ${`test.cfg_${run}%`}`);
      // This file's approvals, so no later test's approvals list reads them (P-0661).
      await tx.execute(
        sql`DELETE FROM admin_approvals WHERE requested_by = ANY(${`{${admins.join(',')}}`}::uuid[])`,
      );
    });
    await Promise.all([
      database.close(),
      production.close(),
      owner.close(),
      ownerProduction.close(),
    ]);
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
  const reason = 'a synthetic config change for the test';
  const etagOf = async (path: string) =>
    (await call(editor, 'GET', path)).headers.get('etag') ?? '';
  const approve = async (res: Response) => {
    expect(res.status).toBe(202);
    const id = (await json(res)).approval_id as string;
    const result = await access.approvals.approve(actor(decider), id, null);
    expect(result).toMatchObject({ ok: true });
    return id;
  };
  const auditActions = async (approvalId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.approvalId, approvalId))
    ).map((row) => row.action);
  const lastAudit = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action, permissionKey: adminAuditLog.permissionKey })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(desc(adminAuditLog.chainSeq))
        .limit(1)
    )[0];

  describe('flags (GAP-MOD02-18, -22)', () => {
    test('create is an approval request in every environment; approved, the flag exists', async () => {
      const body = {
        key: flagKey,
        description: 'a test flag',
        enabled: true,
        rollout_percent: 0,
        rules: { platforms: ['ios'] },
        reason,
      };
      expect((await call(bare, 'POST', '/config/flags', body)).status).toBe(403);
      const id = await approve(await call(editor, 'POST', '/config/flags', body));
      expect(await auditActions(id)).toEqual(
        expect.arrayContaining(['config.flag.create.request', 'config.flag.create']),
      );
      const flag = await json(await call(editor, 'GET', `/config/flags/${flagKey}`));
      expect(flag).toMatchObject({ enabled: true, is_kill_switch: false, overrides_count: 0 });
      expect((await call(editor, 'POST', '/config/flags', body)).status).toBe(409);
    });

    test('rules outside the agreed shape are 422', async () => {
      const res = await call(editor, 'POST', '/config/flags', {
        key: `${flagKey}x`,
        description: 'x',
        enabled: true,
        rollout_percent: 0,
        rules: { planets: ['mars'] },
        reason,
      });
      expect(res.status).toBe(422);
    });

    test('a change needs If-Match and goes through approval; is_kill_switch is not editable', async () => {
      const path = `/config/flags/${flagKey}`;
      expect((await call(editor, 'PATCH', path, { rollout_percent: 50, reason })).status).toBe(428);
      const stale = await call(
        editor,
        'PATCH',
        path,
        { rollout_percent: 50, reason },
        {
          'if-match': '"1"',
        },
      );
      expect(stale.status).toBe(412);
      const etag = await etagOf(path);
      expect(
        (await call(editor, 'PATCH', path, { is_kill_switch: true, reason }, { 'if-match': etag }))
          .status,
      ).toBe(422);
      const id = await approve(
        await call(editor, 'PATCH', path, { rollout_percent: 50, reason }, { 'if-match': etag }),
      );
      expect((await auditActions(id)).sort()).toEqual([
        'approval.approve',
        'approval.execute',
        'config.flag.update',
        'config.flag.update.request',
      ]);
      expect((await json(await call(editor, 'GET', path))).rollout_percent).toBe(50);
      expect(await etagOf(path)).not.toBe(etag);
    });

    test('the list pages by key', async () => {
      const first = await json(await call(editor, 'GET', '/config/flags?limit=25'));
      const keys = (first.items as { key: string }[]).map((flag) => flag.key);
      expect(keys).toEqual([...keys].sort());
      expect(keys).toContain('calls.enabled');
      expect((await call(editor, 'GET', '/config/flags?cursor=nope')).status).toBe(422);
    });
  });

  describe('the kill switch (rule 7, GAP-MOD02-19, TRX-128)', () => {
    test('off at once with a review item for super admins; an override never turns it on', async () => {
      await approve(
        await call(editor, 'POST', '/config/flags', {
          key: killKey,
          description: 'a test kill switch',
          enabled: true,
          rollout_percent: 100,
          is_kill_switch: true,
          reason,
        }),
      );
      const path = `/config/flags/${killKey}`;
      const res = await call(
        editor,
        'PATCH',
        path,
        { enabled: false, reason },
        {
          'if-match': await etagOf(path),
        },
      );
      expect(res.status).toBe(200);
      expect((await json(res)).enabled).toBe(false);
      expect(await lastAudit(killKey)).toEqual({
        action: 'config.flag.kill',
        permissionKey: 'config.flags',
      });
      const bell = await database.db
        .select({ type: adminNotifications.type })
        .from(adminNotifications)
        .where(
          and(
            eq(adminNotifications.adminId, superAdmin.adminId),
            like(adminNotifications.link, `%${killKey}`),
          ),
        )
        .orderBy(adminNotifications.createdAt);
      // The approved create rang first (GAP-MOD02-34), then the kill.
      expect(bell).toEqual([{ type: 'config.flag.create' }, { type: FLAG_KILL_NOTIFICATION }]);
      expect(events.filter((event) => event.adminId === superAdmin.adminId)).toEqual([
        { adminId: superAdmin.adminId, type: CONFIG_CHANGED_EVENT },
      ]);
      expect(cacheDrops).toBe(1);

      // An override set through the endpoint stays without effect on the killed switch.
      const put = await call(editor, 'PUT', `${path}/overrides/${memberId}`, {
        enabled: true,
        reason,
      });
      expect(put.status).toBe(200);
      const noCache: ConfigCache = {
        readRemoteConfig: () => Promise.resolve(null),
        writeRemoteConfig: () => Promise.resolve(),
        readFlags: () => Promise.resolve(null),
        writeFlags: () => Promise.resolve(),
      };
      const reader = createPlatformConfig({
        source: createPostgresConfigSource(database),
        cache: noCache,
        logger: createLogger('error'),
      });
      expect(await reader.flags.isOn(killKey, { userId: memberId })).toBe(false);

      // Turning it back on follows the approval rule.
      const on = await call(
        editor,
        'PATCH',
        path,
        { enabled: true, reason },
        {
          'if-match': await etagOf(path),
        },
      );
      expect(on.status).toBe(202);
    });
  });

  test('GAP-MOD02-34: an approved flag or remote-config change rings the super admins, then config.changed', async () => {
    // Rows behind one link that name one key: remote config links to its list page (P-1105).
    const bellOf = async (link: string, key: string) =>
      (
        await database.db
          .select({ type: adminNotifications.type, title: adminNotifications.title })
          .from(adminNotifications)
          .where(
            and(
              eq(adminNotifications.adminId, superAdmin.adminId),
              eq(adminNotifications.link, link),
            ),
          )
          .orderBy(adminNotifications.createdAt)
      ).filter((row) => row.title.endsWith(` ${key}`));
    const newsOf = (key: string) =>
      news
        .filter(
          (item) =>
            item.adminId === superAdmin.adminId && (item.event.data as { key: string }).key === key,
        )
        .map((item) => item.event);
    // GAP-MOD02-39: a live break-glass super-admin grant hears nothing (the shared rule; the
    // break-glass account itself is covered with superAdminRecipients' own callers).
    const [superRole] = await database.db
      .select({ id: adminRoles.id })
      .from(adminRoles)
      .where(eq(adminRoles.key, 'super_admin'));
    const glassGrant = await makeAdmin('glass_grant', superRole?.id);
    await withAdminTx(database, (tx) =>
      tx.execute(sql`
        UPDATE admin_user_roles SET is_break_glass = true, expires_at = granted_at + interval '1 hour'
         WHERE admin_id = ${glassGrant.adminId}::uuid`),
    );
    const flag = `test.news_${run}`;
    await approve(
      await call(editor, 'POST', '/config/flags', {
        key: flag,
        description: 'a test flag',
        enabled: false,
        rollout_percent: 0,
        reason,
      }),
    );
    const key = `test.cfg_${run}_news`;
    await withAdminTx(owner, (tx) =>
      tx.execute(sql`
        INSERT INTO remote_config (key, value, value_type, description, is_public, permission_key)
        VALUES (${key}, '1', 'int', 'config test key', false, 'config.remote')`),
    );
    const path = `/config/remote/${key}`;
    // Asked but not yet approved: nothing yet.
    const asked = await call(
      editor,
      'PUT',
      path,
      { value: 2, reason },
      { 'if-match': await etagOf(path) },
    );
    expect([await bellOf('/platform/remote-config', key), newsOf(key)]).toEqual([[], []]);
    await approve(asked);
    expect([
      await bellOf(`/platform/flags/${flag}`, flag),
      await bellOf('/platform/remote-config', key),
      newsOf(flag),
      newsOf(key),
    ]).toEqual([
      [{ type: 'config.flag.create', title: `Config change approved: flag ${flag}` }],
      [{ type: 'config.remote.update', title: `Config change approved: remote_config ${key}` }],
      [configChangedEvent({ kind: 'flag', key: flag, action: 'config.flag.create' })],
      [configChangedEvent({ kind: 'remote_config', key, action: 'config.remote.update' })],
    ]);
    // Only the config notices this test can cause: a break-glass close in another suite notifies
    // every super admin, this grant's admin too (`breakglass.closed`; P-0293).
    expect([
      await database.db
        .select({ type: adminNotifications.type })
        .from(adminNotifications)
        .where(
          and(
            eq(adminNotifications.adminId, glassGrant.adminId),
            like(adminNotifications.type, 'config.%'),
          ),
        ),
      news.filter((item) => item.adminId === glassGrant.adminId),
    ]).toEqual([[], []]);
  });

  test('rule 7: turning a kill switch off still needs a fresh re-auth', async () => {
    const key = `test.kill2_${run}`;
    await approve(
      await call(editor, 'POST', '/config/flags', {
        key,
        description: 'a test kill switch',
        enabled: true,
        rollout_percent: 100,
        is_kill_switch: true,
        reason,
      }),
    );
    const stale = await makeAdmin('stale', await role('stale', ['config.flags']));
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date(Date.now() - 3_600_000) })
        .where(eq(adminSessions.id, stale.sessionId)),
    );
    const path = `/config/flags/${key}`;
    const refused = await call(
      stale,
      'PATCH',
      path,
      { enabled: false, reason },
      { 'if-match': await etagOf(path) },
    );
    expect([refused.status, (await json(refused)).reason]).toEqual([403, 'reauth_required']);
    expect((await json(await call(editor, 'GET', path))).enabled).toBe(true);
    const fresh = await call(
      editor,
      'PATCH',
      path,
      { enabled: false, reason },
      { 'if-match': await etagOf(path) },
    );
    expect([fresh.status, (await json(fresh)).enabled]).toEqual([200, false]);
  });

  describe('member overrides (GAP-MOD02-22)', () => {
    test('PUT upserts, GET lists, DELETE removes; unknown flag or member is 404', async () => {
      const base = `/config/flags/${flagKey}/overrides`;
      expect(
        (await call(editor, 'PUT', `${base}/${memberId}`, { enabled: true, reason })).status,
      ).toBe(200);
      const again = await call(editor, 'PUT', `${base}/${memberId}`, { enabled: false, reason });
      expect((await json(again)).enabled).toBe(false);
      expect(await lastAudit(`${flagKey}/${memberId}`)).toMatchObject({
        action: 'config.flag_override.set',
      });
      const list = await json(await call(editor, 'GET', base));
      expect(list.items).toHaveLength(1);
      expect(
        (await json(await call(editor, 'GET', `/config/flags/${flagKey}`))).overrides_count,
      ).toBe(1);
      const missingMember = `${base}/01900000-0000-7000-8000-00000000abcd`;
      expect((await call(editor, 'PUT', missingMember, { enabled: true, reason })).status).toBe(
        404,
      );
      expect(
        (
          await call(editor, 'PUT', `/config/flags/no.such.flag/overrides/${memberId}`, {
            enabled: true,
            reason,
          })
        ).status,
      ).toBe(404);
      expect((await call(editor, 'GET', '/config/flags/no.such.flag/overrides')).status).toBe(404);
      expect((await call(editor, 'DELETE', `${base}/${memberId}`, { reason })).status).toBe(204);
      expect(await lastAudit(`${flagKey}/${memberId}`)).toMatchObject({
        action: 'config.flag_override.delete',
      });
      expect((await call(editor, 'DELETE', `${base}/${memberId}`, { reason })).status).toBe(404);
    });
  });

  describe('remote config (rules 4, 6; GAP-MOD02-21)', () => {
    test('the value only, typed and in range; approved, the version goes up', async () => {
      const path = `/config/remote/${remoteKey}`;
      const etag = await etagOf(path);
      expect(etag).toBe('"1"');
      const put = (value: unknown, extra: Record<string, unknown> = {}) =>
        call(editor, 'PUT', path, { value, reason, ...extra }, { 'if-match': etag });
      expect((await put('7')).status).toBe(422);
      expect((await put(11)).status).toBe(422);
      expect((await put(0)).status).toBe(422);
      expect((await put(7, { is_public: true })).status).toBe(422);
      const id = await approve(await put(7));
      expect((await auditActions(id)).sort()).toEqual([
        'approval.approve',
        'approval.execute',
        'config.remote.update',
        'config.remote.update.request',
      ]);
      const row = await json(await call(editor, 'GET', path));
      expect([row.value, row.version, row.min_value, row.max_value]).toEqual([7, 2, 1, 10]);
      expect((await put(8)).status).toBe(412);
    });

    test('rule 4: a value over each database ceiling is 422', async () => {
      for (const [key, over] of [
        ['intro.voice_max_seconds', 21],
        ['media.clip_max_seconds', 31],
        ['trusted_contacts.max', 4],
        ['groups.max_members', 501],
      ] as const) {
        const path = `/config/remote/${key}`;
        const res = await call(
          editor,
          'PUT',
          path,
          { value: over, reason },
          {
            'if-match': await etagOf(path),
          },
        );
        expect(res.status).toBe(422);
      }
    });

    test('TRX-170: site.help_cache_limit is seeded 50, public, 1 to 500; an approved change reaches GET /public/v1/config', async () => {
      const key = 'site.help_cache_limit';
      const path = `/config/remote/${key}`;
      const seeded = await json(await call(editor, 'GET', path));
      expect(seeded).toMatchObject({
        key,
        value: 50,
        value_type: 'int',
        is_public: true,
        min_value: 1,
        max_value: 500,
        unit: 'articles',
        group_key: 'site',
        permission_key: 'config.remote',
      });
      const put = async (value: unknown) =>
        call(editor, 'PUT', path, { value, reason }, { 'if-match': await etagOf(path) });
      for (const outside of [0, 501, 2.5, '120']) expect((await put(outside)).status).toBe(422);

      // The website reads the database through the config reader; no cache, so the change shows
      // at once (in service the 60 s cache bounds it, rule 3).
      const noCache: ConfigCache = {
        readRemoteConfig: () => Promise.resolve(null),
        writeRemoteConfig: () => Promise.resolve(),
        readFlags: () => Promise.resolve(null),
        writeFlags: () => Promise.resolve(),
      };
      const config = createPlatformConfig({
        source: createPostgresConfigSource(database),
        cache: noCache,
        logger: createLogger('error'),
      });
      const site = createSiteConfig({
        source: createPostgresSiteConfigSource(database),
        flags: config.flags,
        remoteConfig: config.remoteConfig,
      });
      expect((await site.read()).help_cache_limit).toBe(50);
      try {
        await approve(await put(120));
        expect((await site.read()).help_cache_limit).toBe(120);
        expect((await config.remoteConfig.publicValues())[key]).toBe(120);
      } finally {
        await approve(await put(50));
      }
      expect((await site.read()).help_cache_limit).toBe(50);
    });

    test("rule 6: the row's own permission decides who may ask and approve", async () => {
      const path = `/config/remote/${sanctionsKey}`;
      const etag = await etagOf(path);
      const onlyRemote = await makeAdmin('remote-only', await role('remote', ['config.remote']));
      const refused = await call(
        onlyRemote,
        'PUT',
        path,
        { value: { steps: 2 }, reason },
        {
          'if-match': etag,
        },
      );
      expect(refused.status).toBe(403);
      const id = await approve(
        await call(editor, 'PUT', path, { value: { steps: 2 }, reason }, { 'if-match': etag }),
      );
      expect((await auditActions(id)).sort()).toEqual([
        'approval.approve',
        'approval.execute',
        'config.remote.update.sanctions_manage',
        'config.remote.update.sanctions_manage.request',
      ]);
    });

    test('MOD-01 rule 46: admin.* values are checked beyond their range', async () => {
      const ask = async (key: string, value: unknown) => {
        const path = `/config/remote/${key}`;
        return call(editor, 'PUT', path, { value, reason }, { 'if-match': await etagOf(path) });
      };
      const refused = async (key: string, value: unknown, message: string) => {
        const res = await ask(key, value);
        expect(res.status).toBe(422);
        expect(JSON.stringify(await json(res))).toContain(message);
      };
      /** A request the rule lets through; cancelled at once, so nothing is left pending. */
      const accepted = async (key: string, value: unknown) => {
        const res = await ask(key, value);
        expect(res.status).toBe(202);
        const id = (await json(res)).approval_id as string;
        expect(await access.approvals.cancel(actor(editor), id)).toMatchObject({ ok: true });
      };
      const roles = 'admin.trusted_device_required_roles';
      await refused(roles, [], 'MOD-01 rule 46: a non-empty list of role keys');
      await refused(roles, ['super_admin', 'no_such_role'], 'no such role: no_such_role');
      await accepted(roles, ['super_admin', 'finance']);

      const domains = 'admin.allowed_email_domains';
      await refused(domains, [], 'MOD-01 rule 46: a non-empty list of domain names');
      await refused(domains, ['1minit.com', 'not a domain'], 'not a domain name: not a domain');
      await accepted(domains, ['1minit.com']);

      // Seeded: idle 30, warning 5. The warning's own range (1 to 5) keeps it below 30, so the
      // HTTP case is the timeout; the warning's side is in the domain test.
      await refused(
        'admin.session_idle_minutes',
        5,
        'must stay above the idle warning (5 minutes)',
      );
      await accepted('admin.session_idle_warning_minutes', 4);
    });

    test('MOD-17 rule 8 (P-0846): a detection threshold must have its exact shape; null stays allowed', async () => {
      const ask = async (key: string, value: unknown) => {
        const path = `/config/remote/${key}`;
        return call(editor, 'PUT', path, { value, reason }, { 'if-match': await etagOf(path) });
      };
      const stuffing = 'security.detect.credential_stuffing';
      const spraying = 'security.detect.password_spraying';
      for (const [key, value] of [
        [stuffing, { window_minutes: 0, threshold: 5 }],
        [stuffing, { window_minutes: 15 }],
        [spraying, { window_minutes: 60, threshold: 2 }],
      ] as const) {
        const res = await ask(key, value);
        expect(res.status).toBe(422);
        expect(JSON.stringify(await json(res))).toContain('window_minutes');
      }
      for (const [key, value] of [
        [stuffing, { window_minutes: 15, threshold: 50 }],
        [spraying, { window_minutes: 60, threshold: 2, accounts: 20 }],
      ] as const) {
        const res = await ask(key, value);
        expect(res.status).toBe(202);
        const id = (await json(res)).approval_id as string;
        expect(await access.approvals.cancel(actor(editor), id)).toMatchObject({ ok: true });
      }
    });

    test('P-1002 (TRX-778): dm_request.spam_weights must have its exact shape', async () => {
      const path = '/config/remote/dm_request.spam_weights';
      const ask = async (value: unknown) =>
        call(editor, 'PUT', path, { value, reason }, { 'if-match': await etagOf(path) });
      const good = {
        new_account_hours: 72,
        hour_burst: 5,
        day_burst: 12,
        recent_answer_days: 30,
        min_answered: 5,
        weights: {
          new_account: 0.2,
          hour_burst: 0.25,
          day_burst: 0.15,
          decline_share: 0.35,
          note_flagged: 0.5,
        },
      };
      for (const value of [
        { ...good, weights: { ...good.weights, note_flagged: 1.5 } },
        { ...good, extra: 1 },
        { ...good, hour_burst: 0 },
        null,
      ]) {
        const res = await ask(value);
        expect(res.status).toBe(422);
        expect(JSON.stringify(await json(res))).toContain('recent_answer_days');
      }
      const res = await ask(good);
      expect(res.status).toBe(202);
      const id = (await json(res)).approval_id as string;
      expect(await access.approvals.cancel(actor(editor), id)).toMatchObject({ ok: true });
    });

    test('P-0902 (TRX-677): a *_url key takes an https URL or null; "" only where the seed is ""', async () => {
      const ask = async (key: string, value: unknown) => {
        const path = `/config/remote/${key}`;
        return call(editor, 'PUT', path, { value, reason }, { 'if-match': await etagOf(path) });
      };
      for (const [key, value] of [
        ['billing.apple_refund_url', 'http://reportaproblem.apple.com'],
        ['billing.store_manage_url.app_store', 'javascript:alert(1)'],
        ['billing.store_manage_url.google_play', ''],
        ['email.logo_url', 'https://user:pw@cdn.example.com/logo.png'],
        // 0258 (P-0901): seeded null, so "" is refused too.
        ['billing.web_app_url', 'http://pay.example.com'],
        ['billing.web_app_url', ''],
      ] as const) {
        const res = await ask(key, value);
        expect({ key, status: res.status }).toEqual({ key, status: 422 });
        expect(JSON.stringify(await json(res))).toContain('An https URL');
      }
      for (const [key, value] of [
        ['billing.apple_refund_url', 'https://reportaproblem.apple.com'],
        ['billing.store_manage_url.google_play', null],
        ['email.logo_url', ''],
        ['email.logo_url', 'https://cdn.example.com/logo.png'],
        ['billing.web_app_url', 'https://pay.example.com'],
      ] as const) {
        const res = await ask(key, value);
        expect({ key, value, status: res.status }).toEqual({ key, value, status: 202 });
        const id = (await json(res)).approval_id as string;
        expect(await access.approvals.cancel(actor(editor), id)).toMatchObject({ ok: true });
      }
    });

    test('MOD-01 rule 46: two idle writes in flight run one after the other', async () => {
      // From warning 2 and timeout 30, "warning to 5" and "timeout to 5" each pass alone; together
      // they would leave the warning equal to the timeout. The second waits for the first's lock
      // and is checked against what it wrote.
      const executor = remoteUpdateExecutor('config.remote');
      const setIdle = (key: string, value: number) =>
        withAdminTx(database, (tx) =>
          tx.execute(sql`UPDATE remote_config SET value = ${JSON.stringify(value)}::jsonb
                          WHERE key = ${key}`),
        );
      // These are seeded keys: changed and put back under the shared lock the db seeds test
      // reads them under, and put back to what they held, not to fixed numbers.
      const keys = ['admin.session_idle_warning_minutes', 'admin.session_idle_minutes'];
      await withSharedTablesLock(async () => {
        const held = await database.sql<{ key: string; value: number }[]>`
        SELECT key, value FROM remote_config WHERE key IN ${database.sql(keys)}`;
        expect(held).toHaveLength(2);
        await setIdle('admin.session_idle_warning_minutes', 2);
        try {
          let second: Promise<unknown> | undefined;
          await withAdminTx(database, async (tx) => {
            const key = 'admin.session_idle_warning_minutes';
            expect(await executor.check?.(tx, key, { value: 5 })).toBeNull();
            // A second actor on purpose (P-1411): its check must wait for this transaction.
            second = outsideTransaction(() =>
              withAdminTx(
                database,
                async (other) =>
                  (await executor.check?.(other, 'admin.session_idle_minutes', { value: 5 })) ??
                  null,
              ),
            );
            await Bun.sleep(200);
            await tx.execute(sql`UPDATE remote_config SET value = '5'::jsonb WHERE key = ${key}`);
          });
          expect(JSON.stringify(await second)).toContain(
            'MOD-01 rule 46: must stay above the idle warning (5 minutes)',
          );
        } finally {
          for (const row of held) await setIdle(row.key, Number(row.value));
        }
      }, url);
    });

    test('the list filters by group and pages by key', async () => {
      const page = await json(await call(editor, 'GET', '/config/remote?group=intro&limit=25'));
      const items = page.items as { group_key: string }[];
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((item) => item.group_key === 'intro')).toBe(true);
      const first = await json(await call(editor, 'GET', '/config/remote?limit=25'));
      const second = await json(
        await call(editor, 'GET', `/config/remote?limit=25&cursor=${first.next_cursor as string}`),
      );
      const keys = [...(first.items as { key: string }[]), ...(second.items as { key: string }[])];
      expect(new Set(keys.map((item) => item.key)).size).toBe(keys.length);
      expect((await call(editor, 'GET', '/config/remote/no.such.key')).status).toBe(404);
    });
  });

  describe('app versions (rule 9, GAP-MOD02-20)', () => {
    test('the preview counts devices seen in 30 days, not revoked', async () => {
      const res = await call(
        editor,
        'GET',
        '/config/app-versions/preview?platform=ios&min_supported=1.1.0&latest=1.2.0',
      );
      const preview = await json(res);
      // Other rows may exist on a shared database: at least this file's three count.
      expect(preview.window_days).toBe(30);
      expect(preview.devices as number).toBeGreaterThanOrEqual(3);
      expect(preview.below_min_supported as number).toBeGreaterThanOrEqual(2);
      const empty = await json(
        await call(
          editor,
          'GET',
          '/config/app-versions/preview?platform=android&min_supported=1.0.0&latest=1.0.0',
        ),
      );
      if (empty.devices === 0) expect(empty.share_below_latest).toBeNull();
    });

    test('rule 9: a version not in the x.y.z form, or an unknown platform, is 422', async () => {
      const body = {
        platform: 'android',
        min_supported: '1.1.0',
        latest: '1.2.0',
        store_url: `${TEST_STORE_URL_PREFIX}android/${letters}`,
        reason,
      };
      const statuses = [];
      for (const change of [
        { latest: '1.2' },
        { latest: 'v1.2.0' },
        { min_supported: '1.1.0-beta' },
        { min_supported: '1.1.0.4' },
        { platform: 'web' },
        { platform: 'windows' },
      ]) {
        statuses.push(
          (await call(editor, 'POST', '/config/app-versions', { ...body, ...change })).status,
        );
      }
      expect(statuses).toEqual([422, 422, 422, 422, 422, 422]);
      const [count] = (await database.db.execute(
        sql`SELECT count(*)::int AS n FROM app_versions WHERE store_url = ${body.store_url}`,
      )) as unknown as { n: number }[];
      expect(count?.n).toBe(0);
    });

    test('append a row: no approval, latest at least min_supported, current per platform', async () => {
      const body = {
        platform: 'ios',
        min_supported: '1.1.0',
        latest: '1.2.0',
        store_url: `${TEST_STORE_URL_PREFIX}ios/${letters}`,
        reason,
      };
      expect(
        (await call(editor, 'POST', '/config/app-versions', { ...body, latest: '1.0.0' })).status,
      ).toBe(422);
      const res = await call(editor, 'POST', '/config/app-versions', body);
      expect(res.status).toBe(201);
      const created = await json(res);
      const version = created.version as { id: string; is_current: boolean };
      versionIds.push(version.id);
      expect(version.is_current).toBe(true);
      expect(
        (created.preview as { below_min_supported: number }).below_min_supported,
      ).toBeGreaterThanOrEqual(2);
      expect(await lastAudit(version.id)).toMatchObject({ action: 'config.app_version.create' });
      const later = await json(
        await call(editor, 'POST', '/config/app-versions', {
          ...body,
          effective_at: '2099-01-01T00:00:00Z',
        }),
      );
      const future = later.version as { id: string; is_current: boolean };
      versionIds.push(future.id);
      expect(future.is_current).toBe(false);
      const list = await json(await call(editor, 'GET', '/config/app-versions?limit=25'));
      expect((list.items as { id: string }[])[0]?.id).toBe(future.id);
    });
  });

  describe('maintenance (TRX-028)', () => {
    const window = (extra: Record<string, unknown> = {}) => ({
      kind: 'maintenance',
      platforms: ['ios', 'android'],
      starts_at: new Date(Date.now() - 60_000).toISOString(),
      ends_at: new Date(Date.now() + 3_600_000).toISOString(),
      message_key: `test.maintenance_${letters}`,
      read_only: true,
      reason,
      ...extra,
    });

    test('a window is created only when approved, with the approval in approval_id', async () => {
      const id = await approve(await call(editor, 'POST', '/config/maintenance', window()));
      expect(await auditActions(id)).toContain('config.maintenance.start');
      const list = await json(await call(editor, 'GET', '/config/maintenance?limit=100'));
      const created = (
        list.items as { approval_id: string; id: string; is_active: boolean }[]
      ).find((item) => item.approval_id === id);
      expect(created?.is_active).toBe(true);
      windowIds.push(created?.id ?? '');
      // The request names the window it made, as does its audit row (TRX-178).
      const [named] = await database.db.execute<{ approval: string | null; audit: string | null }>(
        sql`SELECT a.target_id AS approval,
                   (SELECT l.target_id FROM admin_audit_log l
                     WHERE l.approval_id = a.id AND l.action = 'config.maintenance.start') AS audit
              FROM admin_approvals a WHERE a.id = ${id}::uuid`,
      );
      expect(named).toEqual({ approval: created?.id ?? null, audit: created?.id ?? null });
    });

    test('P-1015: the banner read answers the windows in force, four fields each, to any signed-in admin whose step-up has lapsed; the list still needs the permission', async () => {
      const approval = await approve(
        await call(editor, 'POST', '/config/maintenance', window({ platforms: ['web'] })),
      );
      const list = await json(await call(editor, 'GET', '/config/maintenance?limit=100'));
      const made = (list.items as { approval_id: string; id: string; ends_at: string }[]).find(
        (item) => item.approval_id === approval,
      );
      const id = made?.id ?? '';
      windowIds.push(id);
      // An admin with no config permission, whose last fresh check was an hour ago.
      const plain = await makeAdmin('plain', await role('plain', ['users.read']));
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date(Date.now() - 3_600_000) })
          .where(eq(adminSessions.id, plain.sessionId)),
      );
      const live = await call(plain, 'GET', '/config/maintenance/live');
      expect(live.status).toBe(200);
      const items = (await json(live)).items as Record<string, unknown>[];
      expect(items.find((item) => item.id === id)).toEqual({
        id,
        platforms: ['web'],
        ends_at: made?.ends_at,
        read_only: true,
      });
      // Only those four fields, on every window: no reason, creator or approval.
      for (const item of items) {
        expect(Object.keys(item).sort()).toEqual(['ends_at', 'id', 'platforms', 'read_only']);
      }
      expect((await call(plain, 'GET', '/config/maintenance')).status).toBe(403);
      // No session: 401.
      expect((await call({ ...plain, cookie: '' }, 'GET', '/config/maintenance/live')).status).toBe(
        401,
      );
      // An ended window is not in force.
      expect(
        (await call(editor, 'POST', `/config/maintenance/${id}/cancel`, { reason })).status,
      ).toBe(200);
      const after = (await json(await call(plain, 'GET', '/config/maintenance/live'))).items as {
        id: string;
      }[];
      expect(after.map((item) => item.id)).not.toContain(id);
    });

    test('a window already over, or ending before it starts, is 422', async () => {
      const past = new Date(Date.now() - 1000).toISOString();
      expect(
        (await call(editor, 'POST', '/config/maintenance', window({ ends_at: past }))).status,
      ).toBe(422);
      expect(
        (
          await call(
            editor,
            'POST',
            '/config/maintenance',
            window({ starts_at: new Date(Date.now() + 7_200_000).toISOString() }),
          )
        ).status,
      ).toBe(422);
      expect(
        (await call(editor, 'POST', '/config/maintenance', window({ platforms: ['ios', 'ios'] })))
          .status,
      ).toBe(422);
    });

    test('ending a window needs no approval; twice is 409', async () => {
      const id = windowIds[0] ?? '';
      const res = await call(editor, 'POST', `/config/maintenance/${id}/cancel`, { reason });
      expect(res.status).toBe(200);
      const ended = await json(res);
      expect(ended.is_active).toBe(false);
      expect(ended.cancelled_at).not.toBeNull();
      expect(await lastAudit(id)).toMatchObject({ action: 'config.maintenance.cancel' });
      expect(
        (await call(editor, 'POST', `/config/maintenance/${id}/cancel`, { reason })).status,
      ).toBe(409);
      expect(
        (
          await call(
            editor,
            'POST',
            '/config/maintenance/01900000-0000-7000-8000-00000000abcd/cancel',
            {
              reason,
            },
          )
        ).status,
      ).toBe(404);
    });
  });

  describe('rule 5 in production mode', () => {
    test('the database refuses an unapproved flag or remote-config write (42501)', async () => {
      const refused = async (statement: ReturnType<typeof sql>) => {
        try {
          await withAdminTx(production, (tx) => tx.execute(statement));
        } catch (error) {
          for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
            if ((e as { code?: string }).code === '42501') return true;
          }
          throw error;
        }
        return false;
      };
      expect(await refused(sql`UPDATE remote_config SET value = '2' WHERE key = ${prodKey}`)).toBe(
        true,
      );
      expect(
        await refused(sql`UPDATE feature_flags SET rollout_percent = 10 WHERE key = ${flagKey}`),
      ).toBe(true);
    });

    // An approved approval inserted for the test, as the engine leaves one before it executes.
    const approved = async (permissionKey: string, targetType: string, targetId: string) => {
      const [row] = (await database.db.execute(
        // The engine always stores the change as `{ before, after }` (P-0661: a row without it
        // breaks every later approvals list a test reads).
        sql`INSERT INTO admin_approvals (permission_key, action, target_type, target_id, reason,
                                         payload, requested_by, status, decided_by, decided_at)
            VALUES (${permissionKey}, 'test.rule5', ${targetType}, ${targetId}, ${reason},
                    '{"before": {}, "after": {}}'::jsonb, ${editor.adminId}::uuid, 'approved',
                    ${decider.adminId}::uuid, now())
            RETURNING id::text AS id`,
      )) as unknown as { id: string }[];
      return row?.id ?? '';
    };
    const tryWrite = async (
      statement: ReturnType<typeof sql>,
      login: () => Database = () => production,
    ) => {
      try {
        await withAdminTx(login(), (tx) => tx.execute(statement));
        return 'written';
      } catch (error) {
        for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
          if ((e as { code?: string }).code === '42501') return '42501';
        }
        throw error;
      }
    };
    const remoteRow = async (key: string) =>
      (
        (await database.db.execute(
          sql`SELECT value, permission_key FROM remote_config WHERE key = ${key}`,
        )) as unknown as { value: unknown; permission_key: string }[]
      )[0];

    test('rule 5: an approval is used once, and only for its own permission, table and key', async () => {
      const own = await approved('config.remote', 'remote_config', prodKey);
      const otherPermission = await approved('config.flags', 'remote_config', prodKey);
      const otherTable = await approved('config.remote', 'feature_flags', prodKey);
      const write = (key: string, value: number, approvalId: string) =>
        tryWrite(
          sql`UPDATE remote_config SET value = ${String(value)}::jsonb, approval_id = ${approvalId}::uuid
               WHERE key = ${key}`,
        );
      expect([
        await write(remoteKey, 3, own),
        await write(prodKey, 3, otherPermission),
        await write(prodKey, 3, otherTable),
        await write(prodKey, 3, own),
        await write(prodKey, 4, own),
        await tryWrite(sql`UPDATE remote_config SET value = '5' WHERE key = ${prodKey}`),
      ]).toEqual(['42501', '42501', '42501', 'written', '42501', '42501']);
      expect(await remoteRow(prodKey)).toEqual({ value: 3, permission_key: 'config.remote' });
      const statuses = (await database.db.execute(
        sql`SELECT status::text AS status FROM admin_approvals
             WHERE id IN (${own}::uuid, ${otherPermission}::uuid, ${otherTable}::uuid)
             ORDER BY array_position(ARRAY[${own}, ${otherPermission}, ${otherTable}]::uuid[], id)`,
      )) as unknown as { status: string }[];
      expect(statuses.map((row) => row.status)).toEqual(['executed', 'approved', 'approved']);
    });

    test("rule 6: changing a key's permission needs an approval under the old permission", async () => {
      const move = async (approvalId: string) =>
        tryWrite(
          sql`UPDATE remote_config SET permission_key = 'config.remote', approval_id = ${approvalId}::uuid
               WHERE key = ${sanctionsKey}`,
          () => ownerProduction,
        );
      expect([
        await move(await approved('config.remote', 'remote_config', sanctionsKey)),
        await move(await approved('sanctions.manage', 'remote_config', sanctionsKey)),
      ]).toEqual(['42501', 'written']);
      expect((await remoteRow(sanctionsKey))?.permission_key).toBe('config.remote');
    });

    test('the approved change goes through; the kill switch off needs none', async () => {
      const registry = createApprovalRegistry();
      registerConfigExecutors(registry);
      const engine = createApprovalEngine({ database: production, registry });
      const asked = await engine.request(actor(editor), {
        action: 'config.remote.update',
        targetId: prodKey,
        change: { value: 2 },
        reason,
      });
      expect(asked.ok).toBe(true);
      if (!asked.ok) return;
      expect(await engine.approve(actor(decider), asked.approvalId, null)).toMatchObject({
        ok: true,
      });
      const [row] = (await database.db.execute(
        sql`SELECT value, version, approval_id::text AS approval_id FROM remote_config
             WHERE key = ${prodKey}`,
      )) as unknown as { value: number; version: number; approval_id: string }[];
      expect(row).toEqual({ value: 2, version: 2, approval_id: asked.approvalId });

      // A kill switch on again, then off in production: no approval, the trigger lets it pass.
      await withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE feature_flags SET enabled = true WHERE key = ${killKey}`),
      );
      const repository = createConfigAdminRepository(production);
      const [flag] = (await database.db.execute(
        sql`SELECT ((extract(epoch from updated_at) * 1000000)::bigint)::text AS etag
              FROM feature_flags WHERE key = ${killKey}`,
      )) as unknown as { etag: string }[];
      const killed = await repository.killFlag(
        {
          actorKind: 'admin',
          adminId: editor.adminId,
          sessionId: editor.sessionId,
          permissionKey: 'config.flags',
          reason,
        },
        killKey,
        flag?.etag ?? '',
      );
      expect(killed.ok).toBe(true);
    });
  });

  test('MOD-09-API-08: the generic route never writes the sanctions ladder, asked or approved', async () => {
    // The ladder has its own route, executor and validator (rule 27): the generic one refuses it
    // when asked and again when an approval filed before the guard is executed.
    const executor = remoteUpdateExecutor('sanctions.manage');
    const ladder = { version: 2, categories: {} };
    await withAdminTx(database, async (tx) => {
      expect(await executor.check?.(tx, 'safety.sanctions_ladder', { value: ladder })).toEqual({
        code: 'illegal_state',
        details: { detail: 'Change the ladder through PUT /admin/v1/sanctions/ladder' },
      });
      const refused = await executor
        .execute(tx, {
          approvalId: crypto.randomUUID(),
          targetId: 'safety.sanctions_ladder',
          change: { value: ladder },
          requestedBy: crypto.randomUUID(),
        } as never)
        .catch((error: unknown) => error);
      expect((refused as { code?: string }).code).toBe('illegal_state');
    });
    const [row] = await database.sql<{ version: number }[]>`
      SELECT version FROM remote_config WHERE key = 'safety.sanctions_ladder'`;
    expect(row?.version).toBeGreaterThanOrEqual(1);
  });

  test('without wiring, every config route answers 503', async () => {
    const res = await call(editor, 'GET', '/config/flags', undefined, {}, unwiredApp);
    expect(res.status).toBe(503);
  });
});

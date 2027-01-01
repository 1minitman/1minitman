import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_PRE_SIGN_IN_OPERATIONS,
  ADMIN_SESSION_SCHEME,
  RATE_LIMIT_POLICY_EXTENSION,
} from '@1minitman/contracts/routes';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { buildOpenApiDocument, createApp } from '../../app';
import { testAppDeps } from '../../platform/observability/test-support';
import type { AdminCheckInput, AdminRequest } from '../../platform/auth/admin';
import { createAdminGuards } from '../../platform/auth';
import { adminScopes, createAdminAccess, createPipelinePorts, scopeAllows } from './index';
import { clampReauthWindowMinutes } from './infrastructure/pipeline-ports';
import {
  ADMIN_PASSWORD_MAX_LENGTH,
  BRAND_WORD,
  MIN_LOCAL_PART_MATCH,
  passwordProblem,
} from './domain/password-policy';
import { createRouter } from '../../platform/http/router';
import { errorHandler } from '../../platform/http/problem';
import { requestContext } from '../../platform/http/middleware';
import { createLogger } from '../../platform/logger';
import { postgresSafetyRisk } from '../safety-risk';

describe('scopeAllows (rule 2)', () => {
  const me = 'admin-1';
  test('global covers everything; own only rows the admin owns', () => {
    expect(scopeAllows([{ kind: 'global', value: null }], {}, me)).toBe(true);
    expect(scopeAllows([{ kind: 'own', value: null }], { ownerAdminId: me }, me)).toBe(true);
    expect(scopeAllows([{ kind: 'own', value: null }], { ownerAdminId: 'other' }, me)).toBe(false);
  });
  test('country, city and queue match their value; no scope allows nothing', () => {
    expect(scopeAllows([{ kind: 'country', value: 'NG' }], { country: 'NG' }, me)).toBe(true);
    expect(scopeAllows([{ kind: 'country', value: 'NG' }], { country: 'GH' }, me)).toBe(false);
    expect(scopeAllows([{ kind: 'city', value: 'Lagos' }], { city: 'Lagos' }, me)).toBe(true);
    expect(scopeAllows([{ kind: 'queue', value: 'reports' }], { queue: 'help' }, me)).toBe(false);
    expect(scopeAllows([], { country: 'NG' }, me)).toBe(false);
  });

  test('a valued scope without its value covers nothing, not even a row without that field', () => {
    for (const kind of ['country', 'city', 'queue'] as const) {
      expect(scopeAllows([{ kind, value: null }], {}, me)).toBe(false);
      expect(scopeAllows([{ kind, value: null }], { [kind]: null }, me)).toBe(false);
    }
  });
});

interface AdminOperation {
  path: string;
  template: string;
  method: string;
  permission: unknown;
  security: unknown;
  /** The operation declares a rate-limit policy: requests to it share a limiter (P-0605). */
  rateLimited: boolean;
}

/** Every operation under `/admin/v1` in an OpenAPI document, declared or not. */
const adminOperations = (doc: { paths?: Record<string, unknown> }): AdminOperation[] =>
  Object.entries(doc.paths ?? {})
    .filter(([path]) => path.startsWith('/admin/v1'))
    .flatMap(([path, item]) =>
      Object.entries(item as Record<string, Record<string, unknown>>).map(([method, op]) => ({
        path: path.replace(/\{[^}]+\}/g, '00000000-0000-0000-0000-000000000000'),
        // As declared, `{param}` kept: what ADMIN_PRE_SIGN_IN_OPERATIONS lists.
        template: path,
        method: method.toUpperCase(),
        permission: op[ADMIN_PERMISSION_EXTENSION],
        security: op.security,
        rateLimited:
          op[RATE_LIMIT_POLICY_EXTENSION] !== null && op[RATE_LIMIT_POLICY_EXTENSION] !== undefined,
      })),
    );

/**
 * What an admin operation must declare: the session (unless on the pre-sign-in list) and
 * `x-admin-permission` as a key or null. One line per problem.
 */
const declarationProblems = (operations: AdminOperation[]): string[] =>
  operations.flatMap((op) => {
    const where = `${op.method} ${op.template}`;
    const problems: string[] = [];
    const declaresSession = JSON.stringify(op.security ?? []).includes(ADMIN_SESSION_SCHEME);
    if (!declaresSession && !ADMIN_PRE_SIGN_IN_OPERATIONS.includes(where)) {
      problems.push(`${where}: no adminSession security`);
    }
    if (!(op.permission === null || typeof op.permission === 'string')) {
      problems.push(`${where}: no ${ADMIN_PERMISSION_EXTENSION}`);
    }
    return problems;
  });

describe('admin operation declarations (MOD-01-API-03 enumeration)', () => {
  test('the check fails for an operation that declares neither session nor permission', () => {
    const doc = {
      paths: {
        '/admin/v1/forgotten': { get: { responses: {} } },
        '/admin/v1/ok': {
          get: {
            security: [{ [ADMIN_SESSION_SCHEME]: [] }],
            [ADMIN_PERMISSION_EXTENSION]: 'audit.read',
          },
        },
        '/health': { get: {} },
      },
    };
    expect(declarationProblems(adminOperations(doc))).toEqual([
      'GET /admin/v1/forgotten: no adminSession security',
      `GET /admin/v1/forgotten: no ${ADMIN_PERMISSION_EXTENSION}`,
    ]);
  });
});

/**
 * The admin operations open to any signed-in admin (`x-admin-permission: null`): sign-in steps,
 * the admin's own account, sessions, factors, devices, notifications, saved views and exports, the
 * approvals they take part in, search (filtered by the caller's permissions) and the event stream.
 * Pinned so that an operation cannot ship without a permission unnoticed (MOD-19-QA-01a, P-0598;
 * TRX-383): adding one here is a reviewed decision.
 */
const SESSION_ONLY_OPERATIONS = [
  'DELETE /admin/v1/me/mfa/{factor_id}',
  'DELETE /admin/v1/me/sessions/{session_id}',
  'DELETE /admin/v1/saved-views/{view_id}',
  'GET /admin/v1/admin-devices',
  'GET /admin/v1/approvals',
  'GET /admin/v1/approvals/count',
  'GET /admin/v1/approvals/{approval_id}',
  // P-1015 (TRX-791), ruled by api-coordinator on 25 Dec 2026: the header banner's windows in
  // force, four fields that members already read from `GET /v1/config`.
  'GET /admin/v1/config/maintenance/live',
  'GET /admin/v1/exports',
  'GET /admin/v1/exports/{id}',
  // P-1201 (TRX-975), ruled by api-coordinator on 28 Dec 2026 (ruling 1): staff help is for every
  // staff member, so the live staff-audience help articles need a session and no permission.
  'GET /admin/v1/help/staff-articles',
  'GET /admin/v1/help/staff-articles/{id}',
  'GET /admin/v1/me',
  'GET /admin/v1/me/sessions',
  'GET /admin/v1/notifications',
  'GET /admin/v1/saved-views',
  'GET /admin/v1/search',
  'GET /admin/v1/security-alerts',
  'GET /admin/v1/stream',
  'PATCH /admin/v1/saved-views/{view_id}',
  'POST /admin/v1/admin-devices',
  'POST /admin/v1/admin-devices/{device_id}/revoke',
  'POST /admin/v1/approvals/{approval_id}/cancel',
  'POST /admin/v1/auth/keep-alive',
  'POST /admin/v1/auth/mfa/totp',
  'POST /admin/v1/auth/mfa/webauthn/options',
  'POST /admin/v1/auth/mfa/webauthn/verify',
  'POST /admin/v1/auth/password',
  'POST /admin/v1/auth/recovery-code',
  'POST /admin/v1/auth/sign-out',
  'POST /admin/v1/auth/step-up',
  'POST /admin/v1/auth/step-up/webauthn/options',
  'POST /admin/v1/exports/{id}/download-link',
  'POST /admin/v1/invites/{token}/accept',
  'POST /admin/v1/me/mfa/totp/confirm',
  'POST /admin/v1/me/mfa/totp/start',
  'POST /admin/v1/me/mfa/webauthn/register/options',
  'POST /admin/v1/me/mfa/webauthn/register/verify',
  'POST /admin/v1/me/password',
  'POST /admin/v1/me/recovery-codes/regenerate',
  'POST /admin/v1/me/sessions/revoke-others',
  'POST /admin/v1/notifications/read-all',
  'POST /admin/v1/notifications/{notification_id}/read',
  'POST /admin/v1/saved-views',
  'POST /admin/v1/search',
  'POST /admin/v1/security-alerts/{alert_id}/respond',
];

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('the admin pipeline on PostgreSQL (rules 1-3, 6, 49)', () => {
  let database: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const sessions: string[] = [];
  const rules: string[] = [];
  const roleIds: string[] = [];
  let holder: { adminId: string; sessionId: string; token: string };
  let bare: { adminId: string; sessionId: string; token: string };

  const makeAdmin = async (
    label: string,
    roleKey?: string,
    scope: { kind: 'global' | 'country'; value: string | null } = { kind: 'global', value: null },
  ) => {
    const access = createAdminAccess({ appEnv: 'staging', database });
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Pipeline Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      if (roleKey) {
        const [role] = await tx
          .select({ id: adminRoles.id })
          .from(adminRoles)
          .where(eq(adminRoles.key, roleKey));
        await tx.insert(adminUserRoles).values({
          adminId: id,
          roleId: role?.id ?? '',
          scopeKind: scope.kind,
          scopeValue: scope.value,
        });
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
    sessions.push(issued.sessionId);
    return { adminId, sessionId: issued.sessionId, token: issued.token };
  };

  beforeAll(async () => {
    // P-1390 (TRX-1165): more connections than the enumeration test sends requests at once
    // (`CONCURRENCY`, 8), so its requests never wait on each other for a connection while one of
    // them holds the audit chain's lock.
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 10 });
    holder = await makeAdmin('holder', 'super_admin');
    bare = await makeAdmin('bare');
  });

  afterAll(async () => {
    // P-1390: the pool is closed even when the clean-up fails, so no connection of this file (and
    // no transaction on one) outlives it into the next test file.
    try {
      await cleanUp();
    } finally {
      await database.close();
    }
  });

  const cleanUp = () =>
    withAdminTx(database, async (tx) => {
      for (const id of rules)
        await tx.execute(sql`DELETE FROM ip_access_rules WHERE id = ${id}::uuid`);
      await tx.delete(adminSessions).where(inArray(adminSessions.id, sessions));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      if (roleIds.length > 0) {
        await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
        await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      }
      await tx.delete(adminMfaFactors).where(inArray(adminMfaFactors.adminId, admins));
      await tx.delete(adminUsers).where(inArray(adminUsers.id, admins));
    });

  const input = (
    who: { adminId: string; sessionId: string },
    permission: string,
    extra: Partial<AdminRequest> = {},
  ) =>
    ({
      principal: { adminId: who.adminId, sessionId: who.sessionId },
      permission,
      scoped: false,
      request: {
        method: 'GET',
        path: '/admin/v1/x',
        headers: new Headers(),
        ip: '203.0.113.7',
        ...extra,
      },
    }) satisfies AdminCheckInput;
  const ports = () => createAdminAccess({ appEnv: 'staging', database }).ports;
  const setUser = (adminId: string, values: Partial<typeof adminUsers.$inferInsert>) =>
    withAdminTx(database, (tx) =>
      tx.update(adminUsers).set(values).where(eq(adminUsers.id, adminId)),
    );

  test('step 3: a permission held now passes; one not held is 403 permission with the key', async () => {
    expect(await ports().permission(input(holder, 'audit.read'))).toEqual({ allow: true });
    expect(await ports().permission(input(bare, 'audit.read'))).toEqual({
      allow: false,
      code: 'permission',
      details: { permission: 'audit.read' },
    });
  });

  test('step 2: suspended or locked refuses; a due password change narrows the session (rule 49)', async () => {
    const who = await makeAdmin('status');
    await setUser(who.adminId, { status: 'suspended' });
    expect(await ports().status(input(who, 'x'))).toEqual({ allow: false, code: 'suspended' });
    const until = new Date(Date.now() + 3_600_000);
    await setUser(who.adminId, { status: 'active', lockedUntil: until });
    expect(await ports().status(input(who, 'x'))).toMatchObject({ allow: false, code: 'locked' });
    await setUser(who.adminId, { lockedUntil: null, passwordChangeRequired: true });
    expect(await ports().status(input(who, 'x'))).toEqual({
      allow: false,
      code: 'password_change_required',
    });
    expect(
      await ports().status(input(who, 'x', { method: 'POST', path: '/admin/v1/me/password' })),
    ).toEqual({ allow: true });
    expect(await ports().status(input(who, 'x', { method: 'GET', path: '/admin/v1/me' }))).toEqual({
      allow: true,
    });
  });

  test('step 5: no rules pass; a deny rule or an allow-list the caller is outside refuses', async () => {
    expect(await ports().ip(input(holder, 'x'))).toEqual({ allow: true });
    expect(await ports().ip(input(holder, 'x', { ip: 'unknown' }))).toEqual({ allow: true });
    const add = async (cidr: string, list: 'allow' | 'deny') => {
      // No model for ip_access_rules yet (MOD-04 owns the table); a bound statement suffices here.
      const expires = list === 'deny' ? new Date(Date.now() + 86_400_000).toISOString() : null;
      const [row] = await withAdminTx(database, (tx) =>
        tx.execute<{ id: string }>(sql`
          INSERT INTO ip_access_rules (cidr, list, scope, reason, expires_at)
          VALUES (${cidr}::cidr, ${list}::list_kind_t, 'admin', 'test', ${expires}::timestamptz)
          RETURNING id`),
      );
      rules.push(row?.id ?? '');
    };
    await add('198.51.100.0/24', 'deny');
    expect(await ports().ip(input(holder, 'x', { ip: 'unknown' }))).toEqual({
      allow: false,
      code: 'ip_not_allowed',
    });
    // P-1355: an IPv6 zone id passes isIP but not the inet cast: refused like no address, no error.
    expect(await ports().ip(input(holder, 'x', { ip: 'fe80::1%eth0' }))).toEqual({
      allow: false,
      code: 'ip_not_allowed',
    });
    expect(await ports().ip(input(holder, 'x', { ip: '198.51.100.9' }))).toEqual({
      allow: false,
      code: 'ip_not_allowed',
    });
    expect(await ports().ip(input(holder, 'x'))).toEqual({ allow: true });
    await add('203.0.113.0/24', 'allow');
    expect(await ports().ip(input(holder, 'x'))).toEqual({ allow: true });
    expect(await ports().ip(input(holder, 'x', { ip: '192.0.2.1' }))).toEqual({
      allow: false,
      code: 'ip_not_allowed',
    });
    expect(await ports().ip(input(holder, 'x', { ip: 'unknown' }))).toEqual({
      allow: false,
      code: 'ip_not_allowed',
    });
    await withAdminTx(database, async (tx) => {
      for (const id of rules)
        await tx.execute(sql`DELETE FROM ip_access_rules WHERE id = ${id}::uuid`);
    });
    rules.length = 0;
  });

  test('step 6: a requires_reauth permission needs MFA within the window on this session', async () => {
    expect(await ports().reauth(input(holder, 'audit.read'))).toEqual({ allow: true });
    expect(await ports().reauth(input(holder, 'users.erase'))).toEqual({ allow: true });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date(Date.now() - 6 * 60_000) })
        .where(eq(adminSessions.id, holder.sessionId)),
    );
    expect(await ports().reauth(input(holder, 'users.erase'))).toEqual({
      allow: false,
      code: 'reauth_required',
      details: { permission: 'users.erase' },
    });
    expect(await ports().reauth(input(holder, 'audit.read'))).toEqual({ allow: true });
  });

  test('adminScopes lists the scopes a permission is held in now', async () => {
    expect(await adminScopes(database, holder.adminId, 'audit.read')).toEqual([
      { kind: 'global', value: null },
    ]);
    expect(await adminScopes(database, bare.adminId, 'audit.read')).toEqual([]);
  });

  test('step 4: a route that is not scoped accepts the permission only in global scope', async () => {
    const regional = await makeAdmin('regional', 'super_admin', { kind: 'country', value: 'NG' });
    expect(await ports().scope(input(holder, 'audit.read'))).toEqual({ allow: true });
    expect(await ports().scope(input(regional, 'audit.read'))).toEqual({
      allow: false,
      code: 'not_found',
    });
    expect(await ports().scope({ ...input(regional, 'audit.read'), scoped: true })).toEqual({
      allow: true,
    });

    // Through a real guard: a route that forgot scope answers 404 to a scoped admin, never data.
    const app = createRouter();
    app.onError(errorHandler);
    app.use('*', requestContext(createLogger('error')));
    const guards = createAdminGuards(createAdminAccess({ appEnv: 'local', database }).ports);
    app.get('/admin/v1/rows', guards.requireAdmin('audit.read'), (c) => c.json({ rows: 'all' }));
    app.get('/admin/v1/scoped-rows', guards.requireAdmin('audit.read', { scoped: true }), (c) =>
      c.json({ ok: true }),
    );
    const as = (who: { token: string }) => ({ headers: { cookie: `mm_admin=${who.token}` } });
    expect((await app.request('/admin/v1/rows', as(regional))).status).toBe(404);
    expect((await app.request('/admin/v1/rows', as(holder))).status).toBe(200);
    expect((await app.request('/admin/v1/scoped-rows', as(regional))).status).toBe(200);
    // The 403-with-key branch on a guarded route: an admin with no grant.
    const res = await app.request('/admin/v1/rows', as(bare));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: 'permission', permission: 'audit.read' });
  });

  test('step 6: an unknown permission and a missing window both refuse', async () => {
    expect(await ports().reauth(input(holder, 'no.such_permission'))).toEqual({
      allow: false,
      code: 'permission',
      details: { permission: 'no.such_permission' },
    });
    const noWindow = createPipelinePorts(
      database,
      () => new Date(),
      () => Promise.resolve(undefined),
    );
    expect(await noWindow.reauth(input(holder, 'users.erase'))).toEqual({
      allow: false,
      code: 'reauth_required',
      details: { permission: 'users.erase' },
    });
    const badWindow = createPipelinePorts(
      database,
      () => new Date(),
      () => Promise.resolve('soon'),
    );
    expect(await badWindow.reauth(input(holder, 'users.erase'))).toEqual({
      allow: false,
      code: 'reauth_required',
      details: { permission: 'users.erase' },
    });
  });

  test('step 6 (P-1043): the window is held to the key bounds: a stored 60 acts as 5, a stored 0 or negative as 1', async () => {
    // P-1043 (TRX-819): the clock is moved, not the session, so later tests see it unchanged.
    const [row] = await database.db
      .select({ reauthAt: adminSessions.reauthAt })
      .from(adminSessions)
      .where(eq(adminSessions.id, holder.sessionId));
    const reauthAt = row!.reauthAt!.getTime();
    const withWindow = (stored: unknown, minutesLater: number) =>
      createPipelinePorts(
        database,
        () => new Date(reauthAt + minutesLater * 60_000),
        () => Promise.resolve(stored),
      ).reauth(input(holder, 'users.erase'));
    const refused = {
      allow: false,
      code: 'reauth_required',
      details: { permission: 'users.erase' },
    } as const;
    expect(await withWindow(60, 10)).toEqual(refused);
    expect(await withWindow(60, 6)).toEqual(refused);
    expect(await withWindow(60, 4)).toEqual({ allow: true });
    for (const stored of [0, -3]) {
      expect(await withWindow(stored, 0.5)).toEqual({ allow: true });
      expect(await withWindow(stored, 2)).toEqual(refused);
    }
    expect(clampReauthWindowMinutes(60)).toBe(5);
    expect(clampReauthWindowMinutes(3)).toBe(3);
    expect(clampReauthWindowMinutes(0)).toBe(1);
    expect(clampReauthWindowMinutes(-3)).toBe(1);
    for (const unreadable of [undefined, null, '', 'soon', true, Number.NaN]) {
      expect(clampReauthWindowMinutes(unreadable)).toBeUndefined();
    }
  });

  test('GET /me returns the admin, roles, permissions with flags and scopes, and environment', async () => {
    const access = createAdminAccess({ appEnv: 'staging', database });
    const me = await access.readMe(holder.adminId, holder.sessionId);
    expect(me?.admin).toMatchObject({
      id: holder.adminId,
      status: 'active',
      password_change_required: false,
    });
    // The name is the role's row (GAP-MOD01-22 c): the console shows it, never the key.
    const [role] = await database.db
      .select({ id: adminRoles.id, name: adminRoles.name })
      .from(adminRoles)
      .where(eq(adminRoles.key, 'super_admin'));
    expect(role?.name).toBeTruthy();
    expect(role?.name).not.toBe('super_admin');
    // The role's id (GAP-MOD01-71, P-0700): what a saved view is shared with.
    expect(me?.roles).toEqual([
      {
        id: role!.id,
        key: 'super_admin',
        name: role!.name,
        scope: { kind: 'global', value: null },
        expires_at: null,
        is_break_glass: false,
      },
    ]);
    expect(me?.permissions.find((p) => p.key === 'users.erase')).toMatchObject({
      requires_reauth: true,
      scopes: [{ kind: 'global', value: null }],
    });
    expect(me?.environment).toBe('staging');
    expect(me?.settings).toEqual({
      password_min_length: 12,
      session_idle_minutes: 30,
      session_idle_warning_minutes: 5,
      reauth_window_minutes: 5,
      recovery_codes_low_water: 2,
      // P-1348 (0359): the console's display zone, seeded WAT.
      display_timezone: 'Africa/Lagos',
      password_max_length: ADMIN_PASSWORD_MAX_LENGTH,
      password_banned_word: BRAND_WORD,
      password_email_name_match_min_length: MIN_LOCAL_PART_MATCH,
    });
    // The served values are the ones the rules judge by (GAP-MOD01-27): each is the edge.
    const rules = { minLength: me!.settings.password_min_length!, email: 'abc@1minit.com' };
    const max = me!.settings.password_max_length;
    expect(passwordProblem('x'.repeat(max), rules)).toBeNull();
    expect(passwordProblem('x'.repeat(max + 1), rules)).toBe('too_long');
    const word = me!.settings.password_banned_word;
    expect(passwordProblem(`long enough ${word.toUpperCase()} phrase`, rules)).toBe('not_allowed');
    const floor = me!.settings.password_email_name_match_min_length;
    const name = 'q'.repeat(floor);
    expect(
      passwordProblem(`long enough ${name} phrase`, { ...rules, email: `${name}@1minit.com` }),
    ).toBe('not_allowed');
    expect(
      passwordProblem(`long enough ${name.slice(1)} phrase`, {
        ...rules,
        email: `${name.slice(1)}@1minit.com`,
      }),
    ).toBeNull();
    expect(me?.session).toMatchObject({ id: holder.sessionId, kind: 'signed_in' });
    expect(me?.passkeys_enabled).toBe(false);
    // A row with a date but no hash (only an invited admin may have none) has no password,
    // so no date (GAP-MOD01-22 b).
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUsers)
        .set({ passwordHash: null, status: 'invited' })
        .where(eq(adminUsers.id, bare.adminId)),
    );
    expect((await access.readMe(bare.adminId, bare.sessionId))?.enrolment).toMatchObject({
      password_set: false,
      password_set_at: null,
    });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUsers)
        .set({ passwordHash: 'synthetic-not-a-real-hash', status: 'active' })
        .where(eq(adminUsers.id, bare.adminId)),
    );
    expect((await access.readMe(bare.adminId, bare.sessionId))?.permissions).toEqual([]);
    // Another admin's session is not this admin's: no answer.
    expect(await access.readMe(bare.adminId, holder.sessionId)).toBeNull();
  });

  test('GET /me: a scoped grant carries the same role id as a global one (GAP-MOD01-71)', async () => {
    const scoped = await makeAdmin('scopedme', 'super_admin', { kind: 'country', value: 'NG' });
    const access = createAdminAccess({ appEnv: 'staging', database });
    const [role] = await database.db
      .select({ id: adminRoles.id })
      .from(adminRoles)
      .where(eq(adminRoles.key, 'super_admin'));
    const me = await access.readMe(scoped.adminId, scoped.sessionId);
    expect(me?.roles).toEqual([
      expect.objectContaining({
        id: role!.id,
        key: 'super_admin',
        scope: { kind: 'country', value: 'NG' },
      }),
    ]);
    // The share target is the role, not the grant: the holder's global grant names the same id.
    const holderMe = await access.readMe(holder.adminId, holder.sessionId);
    expect(holderMe?.roles.map((r) => r.id)).toEqual([role!.id]);
  });

  test('every admin operation: 401 without the cookie, and refused without its permission', async () => {
    const access = createAdminAccess({ appEnv: 'local', database });
    const base = testAppDeps();
    const deps = {
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
      },
    };
    const app = createApp(deps);
    const doc = buildOpenApiDocument(deps, 'admin');
    const operations = adminOperations(doc);
    expect(declarationProblems(operations)).toEqual([]);
    expect(operations.length).toBeGreaterThan(0);
    for (const op of operations) {
      const preSignIn = ADMIN_PRE_SIGN_IN_OPERATIONS.includes(`${op.method} ${op.template}`);
      const anonymous = await app.request(op.path, { method: op.method });
      if (!preSignIn) expect(anonymous.status).toBe(401);
      const res = await app.request(op.path, {
        method: op.method,
        headers: { cookie: `mm_admin=${bare.token}` },
      });
      if (op.permission === null) expect([401, 403]).not.toContain(res.status);
      else {
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'permission', permission: op.permission });
      }
    }
    // Two requests through the real guard for every admin operation, one after another: past bun's
    // 5 s default under a loaded runner (P-0629), so the same explicit ceiling as the next test.
  }, 60_000);

  /** An admin whose one role holds only `permission`, in global scope. */
  const adminHolding = async (permission: string) => {
    const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)] ?? 'a');
    // admin_roles.key is ^[a-z_]{3,40}$: the run and the counter spelt in letters.
    const key = `t_enum_${letters(run)}_${letters(String(roleIds.length))}`;
    // The role and its one permission in one transaction (P-0605).
    const roleId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key,
          name: `Enumeration ${roleIds.length}`,
          description: 'P-0598 enumeration role',
        })
        .returning({ id: adminRoles.id });
      await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey: permission });
      return role!.id;
    });
    roleIds.push(roleId);
    return makeAdmin(`enum${roleIds.length}`, key);
  };

  test('every admin operation: the one permission it declares, held alone, passes the guard (MOD-19-QA-01a)', async () => {
    const access = createAdminAccess({ appEnv: 'local', database });
    const base = testAppDeps();
    const deps = {
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        // The A17 network and device-ban routes check for a global grant through `scopesOf`, wired
        // as main.ts wires it (unwired, they refuse every admin, fail closed).
        safetyRisk: {
          risk: postgresSafetyRisk({
            database,
            config: {
              getOr: (_key: string, fallback: unknown) => Promise.resolve(fallback),
            } as never,
          }),
          scopesOf: (adminId: string, permission: string) =>
            adminScopes(database, adminId, permission),
        },
      },
    };
    const app = createApp(deps);
    const operations = adminOperations(buildOpenApiDocument(deps, 'admin'));
    // Only the pinned operations are open to any signed-in admin.
    expect(
      operations
        .filter((op) => op.permission === null)
        .map((op) => `${op.method} ${op.template}`)
        .sort(),
    ).toEqual([...SESSION_ONLY_OPERATIONS].sort());
    const keys = [
      ...new Set(
        operations.flatMap((op) => (typeof op.permission === 'string' ? [op.permission] : [])),
      ),
    ].sort();
    expect(keys.length).toBeGreaterThan(0);
    const refused: string[] = [];
    // P-0605 (TRX-390): the same check, faster. Per permission the holder's factor is read once;
    // its operations run at most CONCURRENCY at a time, each on its own fresh session, except
    // those with a rate-limit policy, which share a limiter and run one after another. No request
    // has a body or an Idempotency-Key, so a write stops at validation: no row changes under
    // another request.
    const CONCURRENCY = 8;
    const check = async (
      permission: string,
      adminId: string,
      factorId: string,
      op: AdminOperation,
    ) => {
      // A fresh session for each request: no operation can end the one another request uses.
      const issued = await access.sessions.issue({
        adminId,
        mfaFactorId: factorId,
        idleMinutes: 30,
      });
      sessions.push(issued.sessionId);
      const res = await app.request(op.path, {
        method: op.method,
        headers: { cookie: `mm_admin=${issued.token}` },
      });
      if (res.status === 401 || res.status === 403) {
        refused.push(
          `${op.method} ${op.template} (${permission}): ${res.status} ${await res.text()}`,
        );
      } else {
        await res.body?.cancel();
      }
    };
    for (const permission of keys) {
      const holderOfOne = await adminHolding(permission);
      const [factor] = await database.db
        .select({ id: adminMfaFactors.id })
        .from(adminMfaFactors)
        .where(eq(adminMfaFactors.adminId, holderOfOne.adminId));
      const mine = operations.filter((o) => o.permission === permission);
      for (const op of mine.filter((o) => o.rateLimited)) {
        await check(permission, holderOfOne.adminId, factor?.id ?? '', op);
      }
      const free = mine.filter((o) => !o.rateLimited);
      for (let i = 0; i < free.length; i += CONCURRENCY) {
        await Promise.all(
          free
            .slice(i, i + CONCURRENCY)
            .map((op) => check(permission, holderOfOne.adminId, factor?.id ?? '', op)),
        );
      }
    }
    refused.sort();
    expect(refused).toEqual([]);
    // Headroom over bun's 5 s default on a slow runner; the speed-up above is the fix (P-0605).
  }, 60_000);
});

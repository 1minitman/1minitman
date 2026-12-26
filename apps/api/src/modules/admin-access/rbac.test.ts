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
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import type { AdminCheckInput } from '../../platform/auth/admin';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, scopeAllows, type AdminAccess } from './index';
import { sessionCookie } from './infrastructure/session-cookie';
import { uuidTextArray } from './infrastructure/rbac-reader';

// MOD-01-API-07: roles, permissions and grants (rules 25–31; [ADM A05]) through the approval
// engine, and the coordinator's decisions of 8 Dec 2026 (TRX-115).

describe('uuidTextArray (TRX-183)', () => {
  test('binds uuids as one array literal and refuses anything else', () => {
    const id = '01a263f4-e9de-7eee-8eab-0354767d5c21';
    expect(() => uuidTextArray([id, crypto.randomUUID()])).not.toThrow();
    expect(() => uuidTextArray([])).not.toThrow();
    for (const bad of ['a,b', '{x}', `${id}"`, 'not-a-uuid']) {
      expect(() => uuidTextArray([id, bad])).toThrow('uuidTextArray takes uuids only');
    }
  });
});

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('roles and grants on PostgreSQL (rules 25–31)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  /** Role keys are `^[a-z_]{3,40}$`: the run's hex digits become letters. */
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }

  const role = async (key: string, permissions: string[], maxHolders: number | null = null) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `r_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'A role made by the RBAC test',
          maxHolders,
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

  const makeAdmin = async (
    label: string,
    roles: string[] = [],
    status: 'active' | 'invited' | 'suspended' = 'active',
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic RBAC Admin',
          displayName: label,
          status,
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      for (const roleId of roles) await tx.insert(adminUserRoles).values({ adminId: id, roleId });
      await tx.insert(adminMfaFactors).values({
        adminId: id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return id;
    });
    admins.push(adminId);
    if (status !== 'active') return { adminId, sessionId: '', cookie: '' };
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
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.11', userAgent: 'rbac-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  let manager: Who;
  let decider: Who;
  let reader: Who;
  let managesRole = '';
  let decidesRole = '';

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    managesRole = await role('manages', ['roles.manage', 'roles.read']);
    decidesRole = await role('decides', ['approvals.decide', 'roles.manage', 'roles.read']);
    manager = await makeAdmin('manager', [managesRole]);
    decider = await makeAdmin('decider', [decidesRole]);
    reader = await makeAdmin('reader', [await role('reads', ['roles.read'])]);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals, rbac: access.rbac },
      },
    });
  });

  afterAll(async () => {
    // Test roles and their grants go; admins stay with their sessions ended (their approvals
    // and audit rows point at them). A role made by an executed request is found by its key.
    await withAdminTx(database, async (tx) => {
      const made = await tx
        .select({ id: adminRoles.id })
        .from(adminRoles)
        .where(sql`${adminRoles.key} LIKE ${`%${letters}`}`);
      const ids = [...new Set([...roleIds, ...made.map((row) => row.id)])];
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, ids));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, ids));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, ids));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  const REASON = 'a synthetic change for the RBAC test';

  const ask = (who: Who, action: string, targetId: string | null, change: object) =>
    access.approvals.request(actor(who), { action, targetId, change, reason: REASON });

  /** Asks as the manager and approves as the decider; the approval's outcome. */
  const through = async (action: string, targetId: string | null, change: object) => {
    const asked = await ask(manager, action, targetId, change);
    if (!asked.ok) return asked;
    return access.approvals.approve(actor(decider), asked.approvalId, null);
  };

  /** The approval's `target_id` and its action's audit row's, after execution (TRX-178). */
  const targetsOf = async (approvalId: string, action: string) => {
    const [row] = await database.db.execute<{ approval: string | null; audit: string | null }>(sql`
      SELECT a.target_id AS approval,
             (SELECT l.target_id FROM admin_audit_log l
               WHERE l.approval_id = a.id AND l.action = ${action}) AS audit
        FROM admin_approvals a WHERE a.id = ${approvalId}::uuid`);
    return row;
  };

  const permissionsOf = async (roleId: string) =>
    (
      await database.db
        .select({ key: adminRolePermissions.permissionKey })
        .from(adminRolePermissions)
        .where(eq(adminRolePermissions.roleId, roleId))
    )
      .map((row) => row.key)
      .sort();

  const effective = async (adminId: string) =>
    database.db.execute<{ permission_key: string; scope_kind: string; scope_value: string | null }>(
      sql`SELECT permission_key, scope_kind::text AS scope_kind, scope_value
          FROM v_admin_effective_permissions WHERE admin_id = ${adminId}::uuid`,
    );

  const systemRole = async (key: string) =>
    (
      await database.db
        .select({ id: adminRoles.id })
        .from(adminRoles)
        .where(eq(adminRoles.key, key))
    )[0]?.id ?? '';

  test('rule 25: super_admin holds every permission of the catalogue', async () => {
    const [row] = await database.db.execute<{ missing: number }>(sql`
      SELECT count(*)::int AS missing FROM admin_permissions p
      WHERE NOT EXISTS (
        SELECT 1 FROM admin_role_permissions rp JOIN admin_roles r ON r.id = rp.role_id
        WHERE r.key = 'super_admin' AND rp.permission_key = p.key)`);
    expect(row?.missing).toBe(0);
  });

  test('rule 26: a system role is never renamed, edited or retired; it can be cloned', async () => {
    const reviewer = await systemRole('reviewer');
    for (const [action, change] of [
      ['role.update', { name: 'Renamed reviewer' }],
      ['role.permissions.set', { permissions: ['users.read'] }],
      ['role.retire', {}],
    ] as const) {
      const result = await ask(manager, action, reviewer, change);
      expect(result).toMatchObject({ ok: false, code: 'illegal_state' });
    }
    const clone = await through('role.clone', null, {
      key: `c_reviewer_${letters}`,
      name: 'Reviewer copy',
      description: 'A copy of the reviewer role for the test',
      max_holders: null,
      permissions: await permissionsOf(reviewer),
      source_role_id: reviewer,
    });
    expect(clone.ok).toBe(true);
    const [copy] = await database.db
      .select({ id: adminRoles.id, isSystem: adminRoles.isSystem })
      .from(adminRoles)
      .where(eq(adminRoles.key, `c_reviewer_${letters}`));
    expect(copy?.isSystem).toBe(false);
    expect(await permissionsOf(copy?.id ?? '')).toEqual(await permissionsOf(reviewer));
    // The clone's request names the role it made (TRX-178).
    expect(clone.ok && clone.approval.targetId).toBe(copy?.id ?? null);
    expect(await targetsOf(clone.ok ? clone.approval.id : '', 'role.clone')).toEqual({
      approval: copy?.id ?? null,
      audit: copy?.id ?? null,
    });
  });

  test('create: a key in use is 409 duplicate; a missing dependency is 422 naming it', async () => {
    const key = `n_role_${letters}`;
    const base = {
      key,
      name: 'New role',
      description: 'A role made through approval',
      max_holders: 3,
    };
    const missing = await ask(manager, 'role.create', null, {
      ...base,
      permissions: ['users.ban'],
    });
    expect(missing).toMatchObject({ ok: false, code: 'validation' });
    expect(JSON.stringify(missing)).toContain('users.read');
    const made = await through('role.create', null, {
      ...base,
      permissions: ['users.ban', 'users.read'],
    });
    expect(made.ok).toBe(true);
    // The request names the role it made (TRX-178).
    const [created] = await database.db
      .select({ id: adminRoles.id })
      .from(adminRoles)
      .where(eq(adminRoles.key, key));
    expect(await targetsOf(made.ok ? made.approval.id : '', 'role.create')).toEqual({
      approval: created?.id ?? null,
      audit: created?.id ?? null,
    });
    expect(await ask(manager, 'role.create', null, { ...base, permissions: [] })).toMatchObject({
      ok: false,
      code: 'duplicate',
    });
  });

  test('update, permissions, retire and restore of a custom role; rule 31 at once', async () => {
    const custom = await role('custom', ['users.read']);
    const holder = await makeAdmin('custom-holder', [custom]);
    expect((await through('role.update', custom, { name: 'Renamed custom' })).ok).toBe(true);
    const [renamed] = await database.db
      .select({ name: adminRoles.name })
      .from(adminRoles)
      .where(eq(adminRoles.id, custom));
    expect(renamed?.name).toBe('Renamed custom');
    expect(
      (await through('role.permissions.set', custom, { permissions: ['users.read', 'users.ban'] }))
        .ok,
    ).toBe(true);
    expect(await permissionsOf(custom)).toEqual(['users.ban', 'users.read']);
    expect((await effective(holder.adminId)).map((row) => row.permission_key).sort()).toEqual([
      'users.ban',
      'users.read',
    ]);
    // Rule 31: retired, its permissions leave the holder at once.
    expect((await through('role.retire', custom, {})).ok).toBe(true);
    expect(await effective(holder.adminId)).toHaveLength(0);
    expect(await ask(manager, 'role.retire', custom, {})).toMatchObject({
      ok: false,
      code: 'illegal_state',
    });
    expect((await through('role.restore', custom, {})).ok).toBe(true);
    expect(await effective(holder.adminId)).toHaveLength(2);
    expect(await ask(manager, 'role.restore', custom, {})).toMatchObject({
      ok: false,
      code: 'illegal_state',
    });
  });

  test('rule 28: nobody asks for or decides a change to a role they hold', async () => {
    const shared = await role('shared', ['users.read']);
    const asker = await makeAdmin('asker-holds', [managesRole, shared]);
    expect(await ask(asker, 'role.permissions.set', shared, { permissions: [] })).toEqual({
      ok: false,
      code: 'permission',
      details: { permission: 'roles.manage' },
    });
    const holdingDecider = await makeAdmin('decider-holds', [decidesRole, shared]);
    const asked = await ask(manager, 'role.permissions.set', shared, { permissions: [] });
    if (!asked.ok) throw new Error(asked.code);
    expect(await access.approvals.approve(actor(holdingDecider), asked.approvalId, null)).toEqual({
      ok: false,
      code: 'permission',
      details: { permission: 'roles.manage' },
    });
    expect((await access.approvals.approve(actor(decider), asked.approvalId, null)).ok).toBe(true);
  });

  test('rule 28: nobody asks for or decides their own grant', async () => {
    const plain = await role('plain', ['users.read']);
    const grant = { role_id: plain, scope_kind: 'global', scope_value: null, expires_at: null };
    expect(await ask(manager, 'grant.create', manager.adminId, grant)).toEqual({
      ok: false,
      code: 'permission',
      details: { permission: 'roles.manage' },
    });
    const asked = await ask(manager, 'grant.create', decider.adminId, grant);
    if (!asked.ok) throw new Error(asked.code);
    expect(await access.approvals.approve(actor(decider), asked.approvalId, null)).toEqual({
      ok: false,
      code: 'permission',
      details: { permission: 'roles.manage' },
    });
  });

  test('rule 27: max_holders counts admins once, not break-glass, at request and at approval', async () => {
    const limited = await role('limited', ['users.read'], 2);
    const first = await makeAdmin('holder-one');
    const second = await makeAdmin('holder-two');
    const third = await makeAdmin('holder-three');
    const grant = (scopeKind = 'global', scopeValue: string | null = null) => ({
      role_id: limited,
      scope_kind: scopeKind,
      scope_value: scopeValue,
      expires_at: null,
    });
    expect((await through('grant.create', first.adminId, grant())).ok).toBe(true);
    // The same admin in another scope takes no second place.
    expect((await through('grant.create', first.adminId, grant('country', 'NG'))).ok).toBe(true);
    // A break-glass grant is not counted (rule 24).
    await withAdminTx(database, (tx) =>
      tx.insert(adminUserRoles).values({
        adminId: third.adminId,
        roleId: limited,
        isBreakGlass: true,
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    );
    // Two requests while one place is free: both are accepted, the second approval is refused.
    const forSecond = await ask(manager, 'grant.create', second.adminId, grant());
    const forThird = await ask(manager, 'grant.create', third.adminId, grant('country', 'GH'));
    if (!forSecond.ok || !forThird.ok) throw new Error('request refused');
    expect((await access.approvals.approve(actor(decider), forSecond.approvalId, null)).ok).toBe(
      true,
    );
    expect(await access.approvals.approve(actor(decider), forThird.approvalId, null)).toEqual({
      ok: false,
      code: 'illegal_state',
      details: { detail: 'the role has as many holders as it allows', limit: 2, used: 2 },
    });
    // Refused before the change: the request is still pending.
    const [still] = await database.db.execute<{ status: string }>(
      sql`SELECT status::text AS status FROM admin_approvals WHERE id = ${forThird.approvalId}::uuid`,
    );
    expect(still?.status).toBe('pending');
    // And a new request is refused at once.
    expect(await ask(manager, 'grant.create', third.adminId, grant('country', 'KE'))).toMatchObject(
      {
        ok: false,
        code: 'illegal_state',
        details: { limit: 2, used: 2 },
      },
    );
  });

  test('rule 29: own is refused; the kind must be allowed by a permission; the value must exist', async () => {
    const mixed = await role('mixed', ['users.read', 'approvals.read']);
    const globalOnly = await role('globalonly', ['approvals.read']);
    const subject = await makeAdmin('scope-subject');
    const grant = (roleId: string, kind: string, value: string | null) =>
      ask(manager, 'grant.create', subject.adminId, {
        role_id: roleId,
        scope_kind: kind,
        scope_value: value,
        expires_at: null,
      });
    expect(await grant(mixed, 'own', null)).toEqual({
      ok: false,
      code: 'validation',
      details: {
        errors: [
          {
            path: 'scope_kind',
            code: 'not_allowed',
            message: 'own is not a scope a grant can have',
          },
        ],
      },
    });
    expect(await grant(globalOnly, 'country', 'NG')).toMatchObject({
      ok: false,
      code: 'validation',
    });
    expect(await grant(mixed, 'country', 'ZZ')).toMatchObject({ ok: false, code: 'validation' });
    expect(await grant(mixed, 'queue', 'no_such_queue')).toMatchObject({
      ok: false,
      code: 'validation',
    });
    expect(await grant(mixed, 'global', 'NG')).toMatchObject({ ok: false, code: 'validation' });
    expect((await grant(mixed, 'country', 'NG')).ok).toBe(true);
  });

  test('P-1043 (TRX-819): a city grant of a role holding only case and report permissions is refused; a country grant of it, or a city grant of a mixed role, is not', async () => {
    const safety = await role('safetycity', [
      'cases.read',
      'cases.claim',
      'reports.read',
      'reports.action',
    ]);
    const subject = await makeAdmin('city-subject');
    const grant = (kind: string, value: string) =>
      ask(manager, 'grant.create', subject.adminId, {
        role_id: safety,
        scope_kind: kind,
        scope_value: value,
        expires_at: null,
      });
    // City 1 (Lagos) is seeded: the refusal is the kind, not the value.
    expect(await grant('city', '1')).toEqual({
      ok: false,
      code: 'validation',
      details: {
        errors: [
          {
            path: 'scope_kind',
            code: 'not_allowed',
            message: 'no permission of the role can be held in this scope',
          },
        ],
      },
    });
    expect((await grant('country', 'NG')).ok).toBe(true);
    // Ruling (ii): users.read still allows city, so a mixed role's city grant is accepted, as
    // migration 0322's guard keeps one.
    const mixed = await role('safetymixed', ['users.read', 'cases.read', 'reports.read']);
    expect(
      (
        await ask(manager, 'grant.create', subject.adminId, {
          role_id: mixed,
          scope_kind: 'city',
          scope_value: '1',
          expires_at: null,
        })
      ).ok,
    ).toBe(true);
  });

  test('rule 29 is safe: a country grant of a mixed role gives no global-only permission', async () => {
    const mixed = await role('mixedpipe', ['users.read', 'approvals.read']);
    const scoped = await makeAdmin('scoped-holder');
    expect(
      (
        await through('grant.create', scoped.adminId, {
          role_id: mixed,
          scope_kind: 'country',
          scope_value: 'NG',
          expires_at: null,
        })
      ).ok,
    ).toBe(true);
    const input = (permission: string, scoped_: boolean) =>
      ({
        principal: { adminId: scoped.adminId, sessionId: scoped.sessionId },
        permission,
        scoped: scoped_,
        request: {
          method: 'GET',
          path: '/admin/v1/x',
          headers: new Headers(),
          ip: '203.0.113.11',
        },
      }) satisfies AdminCheckInput;
    // Held (step 3), but only in Nigeria: a route that does not match scope refuses (step 4,
    // 404 by rule 2), for the global-only permission and the scopable one alike.
    expect(await access.ports.permission(input('approvals.read', false))).toEqual({ allow: true });
    expect(await access.ports.scope(input('approvals.read', false))).toEqual({
      allow: false,
      code: 'not_found',
    });
    expect(await access.ports.scope(input('users.read', false))).toEqual({
      allow: false,
      code: 'not_found',
    });
    // A scoped route passes the guard and matches its own target: Nigeria, not Ghana.
    expect(await access.ports.scope(input('users.read', true))).toEqual({ allow: true });
    const scopes = await adminScopes(database, scoped.adminId, 'users.read');
    expect(scopeAllows(scopes, { country: 'NG' }, scoped.adminId)).toBe(true);
    expect(scopeAllows(scopes, { country: 'GH' }, scoped.adminId)).toBe(false);
  });

  test('grants: invited allowed, suspended 409, a past expiry 422, a duplicate 409', async () => {
    const plain = await role('grantees', ['users.read']);
    const grant = (expiresAt: string | null = null) => ({
      role_id: plain,
      scope_kind: 'global',
      scope_value: null,
      expires_at: expiresAt,
    });
    const invited = await makeAdmin('invited', [], 'invited');
    const suspended = await makeAdmin('suspended', [], 'suspended');
    expect((await through('grant.create', invited.adminId, grant())).ok).toBe(true);
    expect(await ask(manager, 'grant.create', invited.adminId, grant())).toMatchObject({
      ok: false,
      code: 'duplicate',
    });
    expect(await ask(manager, 'grant.create', suspended.adminId, grant())).toMatchObject({
      ok: false,
      code: 'illegal_state',
    });
    expect(
      await ask(manager, 'grant.create', invited.adminId, {
        ...grant(new Date(Date.now() - 60_000).toISOString()),
        scope_kind: 'country',
        scope_value: 'NG',
      }),
    ).toMatchObject({ ok: false, code: 'validation' });
  });

  test('rule 34: two approvals of grants for one admin never both run, and never fail', async () => {
    const plain = await role('raced', ['users.read']);
    const otherDecider = await makeAdmin('decider-two', [decidesRole]);
    // Each round: two requests for one admin (same scope, then different scopes), approved at
    // once by two deciders. One runs; the other sees the target changed (409), never a 500.
    for (const [round, scopes] of [
      [0, ['NG', 'NG']],
      [1, ['NG', 'GH']],
      [2, ['NG', 'NG']],
      [3, ['GH', 'KE']],
      [4, ['NG', 'NG']],
      [5, ['KE', 'GH']],
    ] as const) {
      const subject = await makeAdmin(`raced-${round}`);
      const asked = await Promise.all(
        scopes.map((value) =>
          ask(manager, 'grant.create', subject.adminId, {
            role_id: plain,
            scope_kind: 'country',
            scope_value: value,
            expires_at: null,
          }),
        ),
      );
      const ids = asked.map((result) => {
        if (!result.ok) throw new Error(result.code);
        return result.approvalId;
      });
      const outcomes = await Promise.all([
        access.approvals.approve(actor(decider), ids[0] ?? '', null),
        access.approvals.approve(actor(otherDecider), ids[1] ?? '', null),
      ]);
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
      expect(outcomes.find((outcome) => !outcome.ok)).toMatchObject({
        code: 'approval_target_changed',
      });
      const made = await database.db
        .select({ id: adminUserRoles.id })
        .from(adminUserRoles)
        .where(eq(adminUserRoles.adminId, subject.adminId));
      expect(made).toHaveLength(1);
    }
  });

  test('an expired grant not yet revoked blocks a new one in its scope, and says so', async () => {
    const plain = await role('lapsed', ['users.read']);
    const subject = await makeAdmin('lapsed');
    await withAdminTx(database, (tx) =>
      tx.insert(adminUserRoles).values({
        adminId: subject.adminId,
        roleId: plain,
        grantedAt: new Date(Date.now() - 7_200_000),
        expiresAt: new Date(Date.now() - 3_600_000),
      }),
    );
    expect(
      await ask(manager, 'grant.create', subject.adminId, {
        role_id: plain,
        scope_kind: 'global',
        scope_value: null,
        expires_at: null,
      }),
    ).toEqual({
      ok: false,
      code: 'duplicate',
      details: { detail: 'an expired grant of this role in this scope must be revoked first' },
    });
  });

  test('rule 30 and revoke: an expired grant gives nothing with no job; a revoked one neither', async () => {
    const plain = await role('timeboxed', ['users.read']);
    const subject = await makeAdmin('timeboxed');
    const [expired] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUserRoles)
        .values({
          adminId: subject.adminId,
          roleId: plain,
          grantedAt: new Date(Date.now() - 7_200_000),
          expiresAt: new Date(Date.now() - 3_600_000),
        })
        .returning({ id: adminUserRoles.id }),
    );
    expect(await effective(subject.adminId)).toHaveLength(0);
    const [live] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUserRoles)
        .values({ adminId: subject.adminId, roleId: plain, scopeKind: 'country', scopeValue: 'GH' })
        .returning({ id: adminUserRoles.id }),
    );
    expect(await effective(subject.adminId)).toHaveLength(1);
    expect((await through('grant.revoke', live?.id ?? '', {})).ok).toBe(true);
    expect(await effective(subject.adminId)).toHaveLength(0);
    expect(await ask(manager, 'grant.revoke', live?.id ?? '', {})).toMatchObject({
      ok: false,
      code: 'illegal_state',
    });
    void expired;
  });

  test('extend: a new grant replaces the old; later only; not revoked, expired or break-glass', async () => {
    const plain = await role('extendable', ['users.read']);
    const subject = await makeAdmin('extendable');
    const day = 86_400_000;
    const [grant] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUserRoles)
        .values({ adminId: subject.adminId, roleId: plain, expiresAt: new Date(Date.now() + day) })
        .returning({ id: adminUserRoles.id }),
    );
    const id = grant?.id ?? '';
    expect(
      await ask(manager, 'grant.extend', id, {
        expires_at: new Date(Date.now() + day / 2).toISOString(),
      }),
    ).toMatchObject({ ok: false, code: 'validation' });
    const later = new Date(Date.now() + 2 * day).toISOString();
    expect((await through('grant.extend', id, { expires_at: later })).ok).toBe(true);
    const rows = await database.db
      .select({
        id: adminUserRoles.id,
        expiresAt: adminUserRoles.expiresAt,
        revokedAt: adminUserRoles.revokedAt,
      })
      .from(adminUserRoles)
      .where(and(eq(adminUserRoles.adminId, subject.adminId), eq(adminUserRoles.roleId, plain)));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === id)?.revokedAt).toBeInstanceOf(Date);
    expect(rows.find((row) => row.id !== id)?.expiresAt?.toISOString()).toBe(later);
    // The old one is revoked now.
    expect(
      await ask(manager, 'grant.extend', id, {
        expires_at: new Date(Date.now() + 3 * day).toISOString(),
      }),
    ).toMatchObject({ ok: false, code: 'illegal_state' });
    const [glass] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUserRoles)
        .values({
          adminId: subject.adminId,
          roleId: plain,
          scopeKind: 'country',
          scopeValue: 'KE',
          isBreakGlass: true,
          expiresAt: new Date(Date.now() + 3_600_000),
        })
        .returning({ id: adminUserRoles.id }),
    );
    expect(
      await ask(manager, 'grant.extend', glass?.id ?? '', {
        expires_at: new Date(Date.now() + 2 * 3_600_000).toISOString(),
      }),
    ).toMatchObject({ ok: false, code: 'illegal_state' });
  });

  test('a second super admin grant must expire within the key’s days', async () => {
    const superAdmin = await systemRole('super_admin');
    const holders = await database.db.execute<{ n: number }>(sql`
      SELECT count(DISTINCT admin_id)::int AS n FROM admin_user_roles
      WHERE role_id = ${superAdmin}::uuid AND revoked_at IS NULL AND NOT is_break_glass
        AND (expires_at IS NULL OR expires_at > now())`);
    // With nobody else holding it, this test makes the first holder itself.
    if ((holders[0]?.n ?? 0) === 0) await makeAdmin('first-super', [superAdmin]);
    const candidate = await makeAdmin('second-super');
    const grant = (expiresAt: string | null) =>
      ask(manager, 'grant.create', candidate.adminId, {
        role_id: superAdmin,
        scope_kind: 'global',
        scope_value: null,
        expires_at: expiresAt,
      });
    expect(await grant(null)).toMatchObject({ ok: false, code: 'validation' });
    expect(await grant(new Date(Date.now() + 400 * 86_400_000).toISOString())).toMatchObject({
      ok: false,
      code: 'validation',
    });
  });

  describe('over HTTP', () => {
    const call = (who: Who, method: string, path: string, body?: unknown) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          cookie: who.cookie,
          'cf-connecting-ip': '203.0.113.11',
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    test('the reads need roles.read and answer the catalogue, roles, matrix and grants', async () => {
      const outsider = await makeAdmin('no-roles');
      expect((await call(outsider, 'GET', '/roles')).status).toBe(403);
      const catalogue = (await (await call(reader, 'GET', '/permissions')).json()) as {
        items: { key: string; depends_on: string[] }[];
      };
      expect(catalogue.items.find((row) => row.key === 'users.ban')?.depends_on).toEqual([
        'users.read',
      ]);
      const roles = (await (await call(reader, 'GET', '/roles')).json()) as {
        items: { key: string; is_system: boolean; max_holders: number | null }[];
      };
      expect(roles.items.find((row) => row.key === 'super_admin')).toMatchObject({
        is_system: true,
        max_holders: 2,
      });
      const detail = (await (
        await call(reader, 'GET', `/roles/${await systemRole('admin')}`)
      ).json()) as { permissions: { key: string; scopable: boolean }[] };
      expect(detail.permissions.find((row) => row.key === 'users.read')?.scopable).toBe(true);
      expect(detail.permissions.find((row) => row.key === 'approvals.read')?.scopable).toBe(false);
      const matrix = (await (await call(reader, 'GET', '/matrix')).json()) as {
        permissions: string[];
        roles: { key: string; permissions: string[] }[];
      };
      expect(matrix.roles.find((row) => row.key === 'super_admin')?.permissions).toHaveLength(
        matrix.permissions.length,
      );
      const grants = (await (
        await call(reader, 'GET', `/grants?admin_id=${manager.adminId}&status=live`)
      ).json()) as { items: { role_id: string; status: string }[] };
      expect(grants.items.map((row) => row.role_id)).toEqual([managesRole]);
      const mine = (await (
        await call(reader, 'GET', `/admins/${manager.adminId}/effective-permissions`)
      ).json()) as { items: { permission_key: string }[] };
      expect(mine.items.map((row) => row.permission_key).sort()).toEqual([
        'roles.manage',
        'roles.read',
      ]);
      expect(
        (await call(reader, 'GET', `/admins/${crypto.randomUUID()}/effective-permissions`)).status,
      ).toBe(404);
    });

    test('every write route stores the request it names, and passes refusals through', async () => {
      const custom = await role('httpwrites', ['users.read']);
      const subject = await makeAdmin('http-subject');
      const day = 86_400_000;
      const [grant] = await withAdminTx(database, (tx) =>
        tx
          .insert(adminUserRoles)
          .values({
            adminId: subject.adminId,
            roleId: custom,
            expiresAt: new Date(Date.now() + day),
          })
          .returning({ id: adminUserRoles.id }),
      );
      const grantId = grant?.id ?? '';
      const later = new Date(Date.now() + 2 * day).toISOString();
      /** Calls a write, expects 202, and reads back what was stored. */
      const stored = async (method: string, path: string, body: object) => {
        const res = await call(manager, method, path, { ...body, reason: REASON });
        expect(res.status).toBe(202);
        const { approval_id: id } = (await res.json()) as { approval_id: string };
        const [row] = await database.db.execute<{
          action: string;
          target_id: string | null;
          after: Record<string, unknown>;
        }>(sql`SELECT action, target_id::text AS target_id, payload->'after' AS after
               FROM admin_approvals WHERE id = ${id}::uuid`);
        return row;
      };
      expect(await stored('PATCH', `/roles/${custom}`, { name: 'Renamed over HTTP' })).toEqual({
        action: 'role.update',
        target_id: custom,
        after: { name: 'Renamed over HTTP' },
      });
      expect(
        await stored('PUT', `/roles/${custom}/permissions`, {
          permissions: ['users.read', 'users.ban'],
        }),
      ).toEqual({
        action: 'role.permissions.set',
        target_id: custom,
        // Stored sorted, as the executor compares it.
        after: { permissions: ['users.ban', 'users.read'] },
      });
      expect(
        await stored('POST', `/roles/${custom}/clone`, {
          key: `x_http_${letters}`,
          name: 'Copied over HTTP',
          description: 'A copy asked for over HTTP',
        }),
      ).toEqual({
        action: 'role.clone',
        target_id: null,
        after: {
          key: `x_http_${letters}`,
          name: 'Copied over HTTP',
          description: 'A copy asked for over HTTP',
          max_holders: null,
          permissions: ['users.read'],
          source_role_id: custom,
        },
      });
      expect(await stored('POST', `/roles/${custom}/retire`, {})).toEqual({
        action: 'role.retire',
        target_id: custom,
        after: {},
      });
      expect(
        await stored('POST', '/grants', {
          admin_id: subject.adminId,
          role_id: custom,
          scope_kind: 'country',
          scope_value: 'GH',
        }),
      ).toEqual({
        action: 'grant.create',
        target_id: subject.adminId,
        after: { role_id: custom, scope_kind: 'country', scope_value: 'GH', expires_at: null },
      });
      expect(await stored('POST', `/grants/${grantId}/extend`, { expires_at: later })).toEqual({
        action: 'grant.extend',
        target_id: grantId,
        after: { expires_at: later },
      });
      expect(await stored('POST', `/grants/${grantId}/revoke`, {})).toEqual({
        action: 'grant.revoke',
        target_id: grantId,
        after: {},
      });
      // Restore of a role that is not retired: the executor's refusal, as the problem.
      const live = await role('httplive', ['users.read']);
      const restore = await call(manager, 'POST', `/roles/${live}/restore`, { reason: REASON });
      expect(restore.status).toBe(409);
      expect(((await restore.json()) as { reason: string }).reason).toBe('illegal_state');
      // Clone of no such role: 404 before any request is stored.
      const missing = await call(manager, 'POST', `/roles/${crypto.randomUUID()}/clone`, {
        key: `y_http_${letters}`,
        name: 'Nothing to copy',
        description: 'A copy of a role that does not exist',
        reason: REASON,
      });
      expect(missing.status).toBe(404);
    });

    test('each write route audits exactly its request; its approval, exactly approve, change, execute', async () => {
      const auditOf = async (approvalId: string) =>
        (
          await database.db
            .select({ action: adminAuditLog.action })
            .from(adminAuditLog)
            .where(eq(adminAuditLog.approvalId, approvalId))
            .orderBy(asc(adminAuditLog.chainSeq))
        ).map((row) => row.action);
      const custom = await role('auditwrites', ['users.read']);
      const subject = await makeAdmin('audit-subject');
      const day = 86_400_000;
      const [grant] = await withAdminTx(database, (tx) =>
        tx
          .insert(adminUserRoles)
          .values({
            adminId: subject.adminId,
            roleId: custom,
            expiresAt: new Date(Date.now() + day),
          })
          .returning({ id: adminUserRoles.id }),
      );
      const grantId = grant?.id ?? '';
      /** Asks over the route, checks the request's audit, approves and checks the rest. */
      const audited = async (action: string, method: string, path: string, body: object) => {
        const res = await call(manager, method, path, { ...body, reason: REASON });
        expect(res.status).toBe(202);
        const { approval_id: id } = (await res.json()) as { approval_id: string };
        expect(await auditOf(id)).toEqual([`${action}.request`]);
        expect((await access.approvals.approve(actor(decider), id, null)).ok).toBe(true);
        expect(await auditOf(id)).toEqual([
          `${action}.request`,
          'approval.approve',
          action,
          'approval.execute',
        ]);
      };
      await audited('role.create', 'POST', '/roles', {
        key: `a_audit_${letters}`,
        name: 'Audited role',
        description: 'A role made to check its audit rows',
        permissions: ['users.read'],
      });
      await audited('role.update', 'PATCH', `/roles/${custom}`, { name: 'Renamed for audit' });
      await audited('role.permissions.set', 'PUT', `/roles/${custom}/permissions`, {
        permissions: ['users.read', 'users.ban'],
      });
      await audited('role.clone', 'POST', `/roles/${custom}/clone`, {
        key: `b_audit_${letters}`,
        name: 'Audited copy',
        description: 'A copy made to check its audit rows',
      });
      await audited('role.retire', 'POST', `/roles/${custom}/retire`, {});
      await audited('role.restore', 'POST', `/roles/${custom}/restore`, {});
      await audited('grant.create', 'POST', '/grants', {
        admin_id: subject.adminId,
        role_id: custom,
        scope_kind: 'country',
        scope_value: 'GH',
      });
      await audited('grant.extend', 'POST', `/grants/${grantId}/extend`, {
        expires_at: new Date(Date.now() + 2 * day).toISOString(),
      });
      const [created] = await database.db
        .select({ id: adminUserRoles.id })
        .from(adminUserRoles)
        .where(
          and(
            eq(adminUserRoles.adminId, subject.adminId),
            eq(adminUserRoles.scopeValue, 'GH'),
            isNull(adminUserRoles.revokedAt),
          ),
        );
      await audited('grant.revoke', 'POST', `/grants/${created?.id ?? ''}/revoke`, {});
    }, 30_000);

    test('a write answers 202 with the request and changes nothing yet (rule 7)', async () => {
      const key = `h_role_${letters}`;
      const res = await call(manager, 'POST', '/roles', {
        key,
        name: 'Over HTTP',
        description: 'A role asked for over HTTP',
        permissions: ['users.read'],
        reason: REASON,
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as { approval_id: string; status: string };
      expect(body.status).toBe('pending');
      const made = await database.db
        .select({ id: adminRoles.id })
        .from(adminRoles)
        .where(eq(adminRoles.key, key));
      expect(made).toHaveLength(0);
      // Without roles.manage: 403 before any request is stored.
      expect(
        (await call(reader, 'POST', `/roles/${managesRole}/retire`, { reason: REASON })).status,
      ).toBe(403);
      // `own` is not in the contract.
      expect(
        (
          await call(manager, 'POST', '/grants', {
            admin_id: reader.adminId,
            role_id: managesRole,
            scope_kind: 'own',
            reason: REASON,
          })
        ).status,
      ).toBe(422);
    });

    test("a role's history (TRX-183): its rows and its grants', under roles.read, without what audit.read alone shows", async () => {
      const custom = await role('history', ['users.read']);
      const other = await role('history_other', ['users.read']);
      const subject = await makeAdmin('history-subject');
      const day = 86_400_000;
      const grantOf = (roleId: string) => ({
        role_id: roleId,
        scope_kind: 'global',
        scope_value: null,
        expires_at: new Date(Date.now() + day).toISOString(),
      });
      expect((await through('role.update', custom, { name: 'History renamed' })).ok).toBe(true);
      expect((await through('grant.create', subject.adminId, grantOf(custom))).ok).toBe(true);
      // The grantee's grant of another role, and an unrelated row on the grantee that names the
      // role in `after` and carries an IP: neither is this role's history.
      expect((await through('grant.create', subject.adminId, grantOf(other))).ok).toBe(true);
      const [given] = await database.db
        .select({ id: adminUserRoles.id })
        .from(adminUserRoles)
        .where(and(eq(adminUserRoles.adminId, subject.adminId), eq(adminUserRoles.roleId, custom)));
      const grantId = given?.id ?? '';
      const later = new Date(Date.now() + 2 * day).toISOString();
      expect((await through('grant.extend', grantId, { expires_at: later })).ok).toBe(true);
      await withAdminTx(database, (tx) =>
        tx.insert(adminAuditLog).values([
          {
            adminId: manager.adminId,
            action: 'admin.update',
            targetType: 'admin_user',
            targetId: subject.adminId,
            after: { role_id: custom, display_name: 'not this role' },
            ip: '203.0.113.99',
          },
          // A role row with a field the history does not show.
          {
            adminId: manager.adminId,
            sessionId: manager.sessionId,
            action: 'role.update',
            targetType: 'admin_role',
            targetId: custom,
            before: { name: 'History renamed', email: 'hidden@example.invalid' },
            after: { name: 'History renamed', email: 'hidden@example.invalid' },
            ip: '203.0.113.98',
            userAgent: 'history-test',
            requestId: 'history-req',
          },
        ]),
      );

      const outsider = await makeAdmin('history-outsider');
      expect((await call(outsider, 'GET', `/roles/${custom}/history`)).status).toBe(403);
      expect((await call(reader, 'GET', `/roles/${crypto.randomUUID()}/history`)).status).toBe(404);
      expect((await call(reader, 'GET', `/roles/${custom}/history?sort=ip:desc`)).status).toBe(422);

      type Entry = Record<string, unknown> & {
        id: string;
        action: string;
        target_type: string;
        after: Record<string, unknown> | null;
        before: Record<string, unknown> | null;
      };
      const res = await call(reader, 'GET', `/roles/${custom}/history`);
      expect(res.status).toBe(200);
      const page = (await res.json()) as { items: Entry[]; next_cursor: string | null };
      expect(page.next_cursor).toBeNull();
      expect(page.items.map((row) => row.action).sort()).toEqual(
        [
          'role.update.request',
          'role.update',
          'grant.create',
          'grant.extend.request',
          'grant.extend',
          'role.update',
        ].sort(),
      );
      const fields = [
        'id',
        'created_at',
        'actor_kind',
        'admin_id',
        'admin_display_name',
        'action',
        'target_type',
        'target_id',
        'grantee_id',
        'grantee_display_name',
        'reason',
        'approval_id',
        'requester_display_name',
        'approver_display_name',
        'source_role_name',
        'before',
        'after',
      ].sort();
      for (const row of page.items) expect(Object.keys(row).sort()).toEqual(fields);
      expect(JSON.stringify(page)).not.toMatch(/203\.0\.113|history-test|history-req|hidden@/);

      const created = page.items.find((row) => row.action === 'grant.create');
      expect(created).toMatchObject({
        target_type: 'admin_user',
        target_id: subject.adminId,
        grantee_id: subject.adminId,
        grantee_display_name: 'history-subject',
        // The executed row is written by the approver.
        admin_display_name: 'decider',
        reason: REASON,
      });
      expect(created?.after).toMatchObject({ role_id: custom, scope_kind: 'global' });
      const extended = page.items.find((row) => row.action === 'grant.extend');
      expect(extended).toMatchObject({
        target_type: 'admin_user_role',
        target_id: grantId,
        grantee_display_name: 'history-subject',
      });
      expect(extended?.after).toMatchObject({ expires_at: later, replaces: grantId });
      const own = page.items.filter((row) => row.target_type === 'admin_role');
      for (const row of own) expect(row).toMatchObject({ grantee_id: null, target_id: custom });
      expect(own.find((row) => row.after?.['name'] === 'History renamed')?.after).toEqual({
        name: 'History renamed',
      });

      // Newest first by default; `created_at:asc` is the same rows the other way.
      const times = page.items.map((row) => `${String(row.created_at)} ${row.id.padStart(20)}`);
      expect(times).toEqual([...times].sort().reverse());
      const ascending = (await (
        await call(reader, 'GET', `/roles/${custom}/history?sort=created_at:asc`)
      ).json()) as { items: Entry[] };
      expect(ascending.items.map((row) => row.id)).toEqual(
        page.items.map((row) => row.id).reverse(),
      );
      // The other role's history has its own grant, and none of this role's rows.
      const others = (await (await call(reader, 'GET', `/roles/${other}/history`)).json()) as {
        items: Entry[];
      };
      expect(others.items.map((row) => row.action)).toEqual(['grant.create']);
    });

    test("a role's history names the requester, the approver and a clone's source (TRX-195, GAP-MOD01-60)", async () => {
      type Entry = {
        action: string;
        admin_display_name: string | null;
        approval_id: string | null;
        requester_display_name: string | null;
        approver_display_name: string | null;
        source_role_name: string | null;
      };
      const historyOf = async (roleId: string) => {
        const res = await call(reader, 'GET', `/roles/${roleId}/history`);
        expect(res.status).toBe(200);
        return ((await res.json()) as { items: Entry[] }).items;
      };
      const custom = await role('names', ['users.read']);

      // Approved and executed: the request row and the executed row both name who asked and
      // who approved; the executed row's actor is the approver.
      const approved = await through('role.update', custom, { name: 'Names approved' });
      expect(approved.ok).toBe(true);
      const approvedId = approved.ok ? approved.approval.id : '';
      // Rejected: the decider did not approve it.
      const refused = await ask(manager, 'role.update', custom, { name: 'Names refused' });
      if (!refused.ok) throw new Error('the request to reject was refused');
      expect(
        (await access.approvals.reject(actor(decider), refused.approvalId, 'not this name')).ok,
      ).toBe(true);
      // Pending: nobody has decided it.
      const pending = await ask(manager, 'role.update', custom, { name: 'Names pending' });
      if (!pending.ok) throw new Error('the pending request was refused');
      // No approval at all, and a `role.clone`-shaped row whose source id is not a uuid.
      await withAdminTx(database, (tx) =>
        tx.insert(adminAuditLog).values([
          {
            adminId: manager.adminId,
            action: 'role.update',
            targetType: 'admin_role',
            targetId: custom,
            after: { name: 'Names direct' },
          },
          {
            adminId: manager.adminId,
            action: 'role.clone',
            targetType: 'admin_role',
            targetId: custom,
            after: { name: 'Odd source', source_role_id: 'not-a-uuid' },
          },
        ]),
      );

      const rows = await historyOf(custom);
      const byApproval = (id: string) => rows.filter((row) => row.approval_id === id);
      expect(
        byApproval(approvedId)
          .map((row) => row.action)
          .sort(),
      ).toEqual(['role.update', 'role.update.request'].sort());
      for (const row of byApproval(approvedId)) {
        expect(row).toMatchObject({
          requester_display_name: 'manager',
          approver_display_name: 'decider',
        });
      }
      expect(byApproval(approvedId).find((row) => row.action === 'role.update')).toMatchObject({
        admin_display_name: 'decider',
      });
      expect(
        byApproval(approvedId).find((row) => row.action === 'role.update.request'),
      ).toMatchObject({ admin_display_name: 'manager' });
      expect(byApproval(refused.approvalId).map((row) => row.action)).toEqual([
        'role.update.request',
      ]);
      for (const row of byApproval(refused.approvalId)) {
        expect(row).toMatchObject({
          requester_display_name: 'manager',
          approver_display_name: null,
        });
      }
      expect(byApproval(pending.approvalId).map((row) => row.action)).toEqual([
        'role.update.request',
      ]);
      for (const row of byApproval(pending.approvalId)) {
        expect(row).toMatchObject({
          requester_display_name: 'manager',
          approver_display_name: null,
        });
      }
      const unapproved = rows.filter((row) => row.approval_id === null);
      expect(unapproved).toHaveLength(2);
      for (const row of unapproved) {
        expect(row).toMatchObject({ requester_display_name: null, approver_display_name: null });
      }
      // Only a clone row names a source, and an odd source id gives null, not an error.
      for (const row of rows) expect(row.source_role_name).toBeNull();

      // A clone names its source role while it exists, and null once it is gone.
      const source = await role('names_source', ['users.read']);
      const gone = await role('names_gone', ['users.read']);
      const cloneOf = async (sourceId: string, key: string) => {
        const made = await through('role.clone', null, {
          key: `${key}_${letters}`,
          name: `Copy ${key}`,
          description: 'A copy made by the history names test',
          max_holders: null,
          permissions: ['users.read'],
          source_role_id: sourceId,
        });
        if (!made.ok || !made.approval.targetId) throw new Error('the clone was not made');
        return made.approval.targetId;
      };
      const copy = await cloneOf(source, 'y_names_copy');
      const orphan = await cloneOf(gone, 'y_names_orphan');
      await withAdminTx(database, async (tx) => {
        await tx.delete(adminRolePermissions).where(eq(adminRolePermissions.roleId, gone));
        await tx.delete(adminRoles).where(eq(adminRoles.id, gone));
      });

      const copied = (await historyOf(copy)).find((row) => row.action === 'role.clone');
      expect(copied).toMatchObject({
        source_role_name: 'Test names_source',
        requester_display_name: 'manager',
        approver_display_name: 'decider',
      });
      const orphaned = (await historyOf(orphan)).find((row) => row.action === 'role.clone');
      expect(orphaned).toMatchObject({ source_role_name: null, approver_display_name: 'decider' });
      // The source role's own history is unchanged: no row there is a clone.
      for (const row of await historyOf(source)) expect(row.source_role_name).toBeNull();
    });
  });
});

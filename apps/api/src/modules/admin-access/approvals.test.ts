import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AdminApprovalAcceptedSchema } from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database, type Tx } from '@1minitman/db';
import {
  adminApprovals,
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
  remoteConfig,
} from '@1minitman/db/schema';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { testAppDeps } from '../../platform/observability/test-support';
import {
  APPROVAL_EXPIRY_KEY,
  ApprovalRegistryError,
  approvalAccepted,
  createAdminAccess,
  createApprovalEngine,
  createApprovalRegistry,
  sameFields,
  type AdminAccess,
  type ApprovalExecutor,
} from './index';
import { withAuditedAdminTx } from './infrastructure/audit-writer';
import { sessionCookie } from './infrastructure/session-cookie';

// MOD-01-API-06: the approval engine (rules 7, 32–36 and 47), with a test executor. The executor
// changes the description of a role this file creates; its permission is `users.suspend`, a
// permission that can be held in a country, so the approver's scope is tested on a real key.

describe('the executor registry', () => {
  test('one executor per action', () => {
    const registry = createApprovalRegistry();
    const executor = {
      action: 'x.change',
      permissionKey: 'x.manage',
      targetType: 'x',
      parse: () => ({}),
      current: () => Promise.resolve({}),
      execute: () => Promise.resolve({ before: null, after: null }),
    };
    registry.register(executor);
    expect(() => registry.register(executor)).toThrow(ApprovalRegistryError);
    expect(registry.actions()).toEqual(['x.change']);
  });

  test('the touched fields compare by value, whatever the key order (rule 34)', () => {
    expect(sameFields({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(sameFields({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameFields({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sameFields({}, null)).toBe(false);
  });

  test('the 202 body of an approval-gated route has the contract shape (rule 7)', () => {
    const body = approvalAccepted({
      approvalId: '01900000-0000-7000-8000-000000000000',
      expiresAt: new Date('2026-12-11T10:00:00Z'),
    });
    expect(AdminApprovalAcceptedSchema.parse(body)).toEqual({
      approval_id: '01900000-0000-7000-8000-000000000000',
      status: 'pending',
      expires_at: '2026-12-11T10:00:00.000Z',
    });
  });
});

const url = process.env.ADMIN_DATABASE_URL;
// The synthetic config key is added and removed as the owner: keys come from migrations and the
// admin login only updates a value (migration 0095).
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)('the approval engine on PostgreSQL (rules 7, 32–36, 47)', () => {
  let database: Database;
  let owner: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const roleIds: string[] = [];
  let target = '';
  /** Executions per approval id: the executor counts, and a retry does not double one. */
  const executions = new Map<string, number>();
  /** What the next execution does: succeed, fail at the provider, or fail as a bug would. */
  let mode: 'ok' | 'provider' | 'bug' = 'ok';
  /** A pause inside the execution, so a second approval overlaps the first. */
  let pauseMs = 0;
  /** A `createdId` the executors report, as an action that creates its target would. */
  let made: string | undefined;

  type Change = { description: string; country: string };
  const executor: ApprovalExecutor<Change> = {
    action: `test_${run}.describe`,
    permissionKey: 'users.suspend',
    targetType: 'admin_role',
    parse: (change) => {
      const value = change as Partial<Change> | null;
      return typeof value?.description === 'string' && typeof value.country === 'string'
        ? { description: value.description, country: value.country }
        : null;
    },
    current: async (tx: Tx, targetId) => {
      const [row] = await tx
        .select({ description: adminRoles.description })
        .from(adminRoles)
        .where(eq(adminRoles.id, targetId ?? ''))
        .for('update');
      return row ? { description: row.description } : null;
    },
    scopeOf: (_tx, _id, change) => Promise.resolve({ country: change.country }),
    execute: async (tx, { approvalId, targetId, change }) => {
      if (mode === 'bug') throw new Error('a bug in the executor');
      if (pauseMs > 0) await Bun.sleep(pauseMs);
      const [before] = await tx
        .select({ description: adminRoles.description })
        .from(adminRoles)
        .where(eq(adminRoles.id, targetId ?? ''));
      await tx
        .update(adminRoles)
        .set({ description: change.description })
        .where(eq(adminRoles.id, targetId ?? ''));
      // Fails after its write: the savepoint must undo it.
      if (mode === 'provider') throw new ProblemError('provider_error');
      executions.set(approvalId, (executions.get(approvalId) ?? 0) + 1);
      return {
        before: before ?? null,
        after: { description: change.description },
        plain: ['description'],
        ...(made === undefined ? {} : { createdId: made }),
      };
    },
  };

  /**
   * A config change as a module would make it: `remote_config` in production, where
   * `enforce_config_approval` accepts the write only under an `approved` approval named in
   * `approval_id` (AD-05). The executor turns production on for its own transaction.
   */
  const configKey = `test.approval_${run}`;
  type ConfigChange = { value: number };
  const configExecutor: ApprovalExecutor<ConfigChange> = {
    action: `test_${run}.config`,
    permissionKey: 'config.remote',
    targetType: 'remote_config',
    parse: (change) => {
      const value = (change as Partial<ConfigChange> | null)?.value;
      return typeof value === 'number' ? { value } : null;
    },
    current: async (tx, targetId) => {
      const [row] = await tx
        .select({ value: remoteConfig.value })
        .from(remoteConfig)
        .where(eq(remoteConfig.key, targetId ?? ''))
        .for('update');
      return row ? { value: row.value } : null;
    },
    execute: async (tx, { approvalId, targetId, change }) => {
      await tx.execute(sql`SELECT set_config('app.env', 'production', true)`);
      await tx
        .update(remoteConfig)
        .set({ value: change.value, approvalId })
        .where(eq(remoteConfig.key, targetId ?? ''));
      if (mode === 'provider') throw new ProblemError('provider_error');
      return { before: null, after: { value: change.value }, plain: ['value'] };
    },
  };

  /**
   * The optional hooks of MOD-01-API-09 (b) (TRX-122): `afterRequest` in the request's own
   * transaction, `onClosed` on reject and cancel. A change asking to fail makes `afterRequest`
   * throw, which must undo the whole request.
   */
  type HookChange = { fail: boolean };
  const hookCalls: { hook: string; approvalId: string; status?: string; note?: string | null }[] =
    [];
  const hookExecutor: ApprovalExecutor<HookChange> = {
    action: `test_${run}.hooked`,
    permissionKey: 'users.suspend',
    targetType: 'admin_role',
    parse: (change) => {
      const fail = (change as Partial<HookChange> | null)?.fail;
      return typeof fail === 'boolean' ? { fail } : null;
    },
    current: () => Promise.resolve({}),
    afterRequest: (_tx, { approvalId, change }) => {
      if (change.fail) return Promise.reject(new ProblemError('illegal_state'));
      hookCalls.push({ hook: 'afterRequest', approvalId });
      return Promise.resolve();
    },
    onClosed: (_tx, { approvalId, status, note }) => {
      hookCalls.push({ hook: 'onClosed', approvalId, status, note });
      return Promise.resolve();
    },
    execute: () =>
      Promise.resolve({
        before: null,
        after: null,
        ...(made === undefined ? {} : { createdId: made }),
      }),
  };

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          // `^[a-z_]{3,40}$`: the run's hex digits become letters.
          key: `a_${key}_${run}`.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a'),
          name: `Test ${key}`,
          description: 'before the approval test',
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

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }

  const makeAdmin = async (
    label: string,
    grants: { roleId: string; kind?: 'global' | 'country'; value?: string }[] = [],
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Approval Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      for (const grant of grants) {
        await tx.insert(adminUserRoles).values({
          adminId: id,
          roleId: grant.roleId,
          scopeKind: grant.kind ?? 'global',
          scopeValue: grant.value ?? null,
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
    // A fresh step-up, so the decision routes pass rule 6.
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
    caller: { ip: '203.0.113.9', userAgent: 'approvals-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  let requester: Who;
  let decider: Who;
  let otherDecider: Who;
  let ghanaDecider: Who;
  /** `approvals.decide` everywhere, the request's permission only in Ghana. */
  let splitDecider: Who;
  let reader: Who;
  let configDecider: Who;
  let bare: Who;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    owner = createDatabase({ url: ownerUrl ?? '', surface: 'admin', appEnv: 'local', max: 1 });
    access = createAdminAccess({ appEnv: 'local', database });
    access.approvalRegistry.register(executor);
    access.approvalRegistry.register(configExecutor);
    access.approvalRegistry.register(hookExecutor);
    const asks = await role('asks', ['users.suspend']);
    const decides = await role('decides', ['approvals.decide', 'users.suspend']);
    const reads = await role('reads', ['approvals.read']);
    const decidesOnly = await role('decidesonly', ['approvals.decide']);
    const decidesConfig = await role('decidesconfig', ['approvals.decide', 'config.remote']);
    target = await role('target', []);
    requester = await makeAdmin('requester', [{ roleId: asks }]);
    decider = await makeAdmin('decider', [{ roleId: decides }]);
    otherDecider = await makeAdmin('other-decider', [{ roleId: decides }]);
    ghanaDecider = await makeAdmin('ghana-decider', [
      { roleId: decides, kind: 'country', value: 'GH' },
    ]);
    splitDecider = await makeAdmin('split-decider', [
      { roleId: decidesOnly },
      { roleId: asks, kind: 'country', value: 'GH' },
    ]);
    reader = await makeAdmin('reader', [{ roleId: reads }]);
    configDecider = await makeAdmin('config-decider', [{ roleId: decidesConfig }]);
    // Written outside production: the trigger only enforces there.
    await withAdminTx(owner, (tx) =>
      tx.insert(remoteConfig).values({
        key: configKey,
        value: 1,
        valueType: 'int',
        description: 'A synthetic key for the approval test',
      }),
    );
    bare = await makeAdmin('bare');
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
      },
    });
  });

  afterAll(async () => {
    // The roles go, so the roles table holds only the seeded ones again. The admins stay, with
    // their sessions ended: their approvals and audit rows point at them, and the audit log
    // refuses deletes. E-mails and role keys are unique to this run.
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roleIds));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await withAdminTx(owner, (tx) =>
      tx.delete(remoteConfig).where(eq(remoteConfig.key, configKey)),
    );
    await Promise.all([database.close(), owner.close()]);
  });

  /** Role descriptions are 10–500 characters (`ck_admin_roles_desc`). */
  const text = (label: string) => `approval test: ${label}`;

  const ask = (description: string, extra: { approverId?: string; country?: string } = {}) =>
    access.approvals.request(actor(requester), {
      action: executor.action,
      targetId: target,
      change: { description: text(description), country: extra.country ?? 'NG' },
      reason: 'a synthetic change for the approval test',
      ...(extra.approverId ? { approverId: extra.approverId } : {}),
    });

  const asked = async (description: string, extra?: Parameters<typeof ask>[1]) => {
    const result = await ask(description, extra);
    if (!result.ok) throw new Error(`request refused: ${result.code}`);
    return result.approvalId;
  };

  const rowOf = async (id: string) => {
    const [row] = await database.db.select().from(adminApprovals).where(eq(adminApprovals.id, id));
    return row;
  };

  const auditOf = async (id: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action, permissionKey: adminAuditLog.permissionKey })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.approvalId, id))
        .orderBy(asc(adminAuditLog.chainSeq))
    ).map((row) => `${row.action}:${row.permissionKey}`);

  const describeOf = async () =>
    (
      await database.db
        .select({ description: adminRoles.description })
        .from(adminRoles)
        .where(eq(adminRoles.id, target))
    )[0]?.description;

  test('rules 7 and 47: a request stores before and after, expires by the key, audits <action>.request', async () => {
    const [config] = await database.db
      .select({ value: remoteConfig.value })
      .from(remoteConfig)
      .where(eq(remoteConfig.key, APPROVAL_EXPIRY_KEY));
    const hours = Number(config?.value);
    const result = await ask('rule 7');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = await rowOf(result.approvalId);
    expect(row?.status).toBe('pending');
    expect(row?.payload).toEqual({
      before: { description: await describeOf() },
      after: { description: text('rule 7'), country: 'NG' },
    });
    expect(row?.permissionKey).toBe('users.suspend');
    expect(row?.targetType).toBe('admin_role');
    expect((row?.expiresAt.getTime() ?? 0) - (row?.requestedAt.getTime() ?? 0)).toBe(
      hours * 3_600_000,
    );
    expect(result.expiresAt.getTime()).toBe(row?.expiresAt.getTime() ?? 0);
    expect(await auditOf(result.approvalId)).toEqual([`${executor.action}.request:users.suspend`]);
  });

  test('rule 47: a missing or out-of-range expiry key refuses 503 and stores nothing', async () => {
    const [config] = await database.db
      .select({ value: remoteConfig.value })
      .from(remoteConfig)
      .where(eq(remoteConfig.key, APPROVAL_EXPIRY_KEY));
    const setValue = (value: unknown) =>
      withAdminTx(database, (tx) =>
        tx.update(remoteConfig).set({ value }).where(eq(remoteConfig.key, APPROVAL_EXPIRY_KEY)),
      );
    const count = async () =>
      (
        await database.db
          .select({ id: adminApprovals.id })
          .from(adminApprovals)
          .where(eq(adminApprovals.requestedBy, requester.adminId))
      ).length;
    const before = await count();
    // The db seeds test reads the seeded admin.* values under the shared lock, so it never sees
    // the moment this key is out of range.
    await withSharedTablesLock(async () => {
      try {
        for (const bad of [0, 169, 'soon', 1.5]) {
          await setValue(bad);
          expect(await ask('rule 47')).toEqual({ ok: false, code: 'dependency_unavailable' });
        }
      } finally {
        await setValue(config?.value);
      }
    }, url);
    expect(await count()).toBe(before);
  });

  test('a request on a target that does not exist is not_found and files nothing', async () => {
    const missing = crypto.randomUUID();
    const result = await access.approvals.request(actor(requester), {
      action: executor.action,
      targetId: missing,
      change: { description: text('missing target'), country: 'NG' },
      reason: 'a synthetic change for the approval test',
    });
    expect(result).toEqual({ ok: false, code: 'not_found' });
    const filed = await database.db
      .select({ id: adminApprovals.id })
      .from(adminApprovals)
      .where(eq(adminApprovals.targetId, missing));
    expect(filed).toEqual([]);
  });

  test('the named approver must be someone who could decide it (GAP-MOD01-10 b)', async () => {
    const codeOf = async (approverId: string) => {
      const result = await ask('named', { approverId });
      return result.ok
        ? 'ok'
        : (result.details as { errors: { path: string; code: string }[] }).errors[0];
    };
    expect(await codeOf(requester.adminId)).toEqual(
      expect.objectContaining({ path: 'approver_id', code: 'self' }),
    );
    expect(await codeOf(bare.adminId)).toEqual(
      expect.objectContaining({ path: 'approver_id', code: 'not_allowed' }),
    );
    // Holds both keys, but in Ghana: the change is in Nigeria.
    expect(await codeOf(ghanaDecider.adminId)).toEqual(
      expect.objectContaining({ path: 'approver_id', code: 'not_allowed' }),
    );
    expect(await codeOf(decider.adminId)).toBe('ok');
  });

  test('rule 32: the requester never decides their own request', async () => {
    const id = await asked('rule 32');
    expect(await access.approvals.approve(actor(requester), id, null)).toEqual({
      ok: false,
      code: 'approval_self',
    });
    expect(await access.approvals.reject(actor(requester), id, 'not my own')).toEqual({
      ok: false,
      code: 'approval_self',
    });
    expect((await rowOf(id))?.status).toBe('pending');
  });

  test('rule 33: the approver holds the decide key and the request key in the target scope', async () => {
    const id = await asked('rule 33');
    expect(await access.approvals.approve(actor(bare), id, null)).toEqual({
      ok: false,
      code: 'permission',
      details: { permission: 'approvals.decide' },
    });
    expect(await access.approvals.approve(actor(reader), id, null)).toEqual({
      ok: false,
      code: 'permission',
      details: { permission: 'approvals.decide' },
    });
    // Outside the scope: as if the request did not exist (rule 2).
    expect(await access.approvals.approve(actor(ghanaDecider), id, null)).toEqual({
      ok: false,
      code: 'not_found',
    });
    expect((await rowOf(id))?.status).toBe('pending');
    // Nor does its state show: decided or named to another admin, it is still 404 (rule 2).
    const named = await asked('rule 33 named', { approverId: decider.adminId });
    expect(await access.approvals.approve(actor(ghanaDecider), named, null)).toEqual({
      ok: false,
      code: 'not_found',
    });
    await access.approvals.reject(actor(decider), id, 'decided before the scope check');
    expect(await access.approvals.approve(actor(ghanaDecider), id, null)).toEqual({
      ok: false,
      code: 'not_found',
    });
    expect(await access.approvals.reject(actor(ghanaDecider), id, 'too late anyway')).toEqual({
      ok: false,
      code: 'not_found',
    });
    // In scope: a Ghanaian change is theirs to decide.
    const ghana = await asked('rule 33 GH', { country: 'GH' });
    const result = await access.approvals.approve(actor(ghanaDecider), ghana, null);
    expect(result.ok).toBe(true);
  });

  test('a named approver: nobody else decides it', async () => {
    const id = await asked('named only', { approverId: otherDecider.adminId });
    expect(await access.approvals.approve(actor(decider), id, null)).toEqual({
      ok: false,
      code: 'permission',
      details: { permission: 'approvals.decide' },
    });
    const result = await access.approvals.approve(actor(otherDecider), id, null);
    expect(result.ok).toBe(true);
  });

  test('rule 34: a target changed since the request refuses 409; an unrelated field does not', async () => {
    const unrelated = await asked('rule 34 unrelated');
    // `name` is not a field the change touches.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminRoles)
        .set({ name: `Renamed ${run}` })
        .where(eq(adminRoles.id, target)),
    );
    expect((await access.approvals.approve(actor(decider), unrelated, null)).ok).toBe(true);

    const changed = await asked('rule 34 changed');
    await withAdminTx(database, (tx) =>
      tx
        .update(adminRoles)
        .set({ description: `edited elsewhere ${run}` })
        .where(eq(adminRoles.id, target)),
    );
    expect(await access.approvals.approve(actor(decider), changed, null)).toEqual({
      ok: false,
      code: 'approval_target_changed',
    });
    expect((await rowOf(changed))?.status).toBe('pending');
    expect(await describeOf()).toBe(`edited elsewhere ${run}`);
  });

  test('rule 35: approval executes once, in one transaction, with every audit row', async () => {
    const id = await asked('rule 35');
    const result = await access.approvals.approve(actor(decider), id, 'looks right to me');
    expect(result.ok).toBe(true);
    const row = await rowOf(id);
    expect(row).toMatchObject({
      status: 'executed',
      decidedBy: decider.adminId,
      decisionNote: 'looks right to me',
      executionError: null,
    });
    expect(row?.executedAt).toBeInstanceOf(Date);
    expect(await describeOf()).toBe(text('rule 35'));
    expect(executions.get(id)).toBe(1);
    expect(await auditOf(id)).toEqual([
      `${executor.action}.request:users.suspend`,
      'approval.approve:approvals.decide',
      `${executor.action}:users.suspend`,
      'approval.execute:approvals.decide',
    ]);
    // Once: a second approval is not pending any more.
    expect(await access.approvals.approve(actor(otherDecider), id, null)).toEqual({
      ok: false,
      code: 'not_pending',
    });
    expect(executions.get(id)).toBe(1);
  });

  test('GAP-MOD01-56: a created target is named on the request and its audit row; a set one stays', async () => {
    made = crypto.randomUUID();
    let createId = '';
    try {
      const create = await access.approvals.request(actor(requester), {
        action: hookExecutor.action,
        targetId: null,
        change: { fail: false },
        reason: 'a synthetic create for the approval test',
      });
      if (!create.ok) throw new Error(`request refused: ${create.code}`);
      createId = create.approvalId;
      expect((await rowOf(create.approvalId))?.targetId).toBeNull();
      const done = await access.approvals.approve(actor(decider), create.approvalId, null);
      expect(done.ok && done.approval.targetId).toBe(made);
      expect((await rowOf(create.approvalId))?.targetId).toBe(made);
      const [verb] = await database.db
        .select({ targetId: adminAuditLog.targetId })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.approvalId, create.approvalId),
            eq(adminAuditLog.action, hookExecutor.action),
          ),
        );
      expect(verb?.targetId).toBe(made);

      // A request with a target keeps it, whatever the executor reports.
      const id = await asked('GAP-MOD01-56');
      expect((await access.approvals.approve(actor(decider), id, null)).ok).toBe(true);
      expect((await rowOf(id))?.targetId).toBe(target);
    } finally {
      made = undefined;
      // The TRX-122 test counts the hook's calls: this request's are not its own.
      for (let i = hookCalls.length - 1; i >= 0; i -= 1) {
        if (hookCalls[i]?.approvalId === createId) hookCalls.splice(i, 1);
      }
    }
  });

  test('two approvers at once: one executes, the other is not_pending', async () => {
    const id = await asked('race');
    // The first holds the row while it executes; the second starts during that time.
    pauseMs = 300;
    let results: Awaited<ReturnType<typeof access.approvals.approve>>[];
    try {
      const first = access.approvals.approve(actor(decider), id, null);
      await Bun.sleep(100);
      results = await Promise.all([first, access.approvals.approve(actor(otherDecider), id, null)]);
    } finally {
      pauseMs = 0;
    }
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toEqual({ ok: false, code: 'not_pending' });
    expect(executions.get(id)).toBe(1);
  });

  test('GAP-MOD01-10 a: a provider failure marks the request failed; a retry executes it once', async () => {
    const id = await asked('provider');
    mode = 'provider';
    try {
      expect(await access.approvals.approve(actor(decider), id, null)).toEqual({
        ok: false,
        code: 'provider_error',
        details: {},
      });
    } finally {
      mode = 'ok';
    }
    expect(await rowOf(id)).toMatchObject({
      status: 'failed',
      executionError: 'provider_error',
      decidedBy: decider.adminId,
      executedAt: null,
    });
    expect(await describeOf()).not.toBe(text('provider'));
    // The requester cannot retry; any eligible decider can, and the first decision stays.
    expect(await access.approvals.approve(actor(requester), id, null)).toEqual({
      ok: false,
      code: 'approval_self',
    });
    const decidedAt = (await rowOf(id))?.decidedAt;
    expect((await access.approvals.approve(actor(otherDecider), id, null)).ok).toBe(true);
    expect(await rowOf(id)).toMatchObject({
      status: 'executed',
      executionError: null,
      decidedBy: decider.adminId,
      decidedAt,
    });
    expect(await describeOf()).toBe(text('provider'));
    expect(executions.get(id)).toBe(1);
    expect(await auditOf(id)).toEqual([
      `${executor.action}.request:users.suspend`,
      'approval.approve:approvals.decide',
      'approval.execute_fail:approvals.decide',
      `${executor.action}:users.suspend`,
      'approval.execute:approvals.decide',
    ]);
  });

  test('in production, a failed config change is retried under the four-eyes trigger', async () => {
    const result = await access.approvals.request(actor(requester), {
      action: configExecutor.action,
      targetId: configKey,
      change: { value: 2 },
      reason: 'a synthetic change for the approval test',
    });
    if (!result.ok) throw new Error(result.code);
    const valueOf = async () =>
      (
        await database.db
          .select({ value: remoteConfig.value })
          .from(remoteConfig)
          .where(eq(remoteConfig.key, configKey))
      )[0]?.value;
    mode = 'provider';
    try {
      expect(await access.approvals.approve(actor(configDecider), result.approvalId, null)).toEqual(
        { ok: false, code: 'provider_error', details: {} },
      );
    } finally {
      mode = 'ok';
    }
    expect((await rowOf(result.approvalId))?.status).toBe('failed');
    expect(await valueOf()).toBe(1);
    // The retry: the trigger sees an approved approval, accepts the write and marks it executed.
    const retried = await access.approvals.approve(actor(configDecider), result.approvalId, null);
    expect(retried.ok).toBe(true);
    expect(await valueOf()).toBe(2);
    expect(await rowOf(result.approvalId)).toMatchObject({
      status: 'executed',
      executionError: null,
    });
  });

  test('a bug in the executor rolls back the decision too: the request stays pending', async () => {
    const id = await asked('bug');
    mode = 'bug';
    try {
      await expect(access.approvals.approve(actor(decider), id, null)).rejects.toThrow('a bug');
    } finally {
      mode = 'ok';
    }
    expect((await rowOf(id))?.status).toBe('pending');
    expect(await auditOf(id)).toEqual([`${executor.action}.request:users.suspend`]);
  });

  test('rule 36: past its expiry a request is not decidable and is left for the job', async () => {
    const id = await asked('rule 36');
    await withAdminTx(database, (tx) =>
      tx
        .update(adminApprovals)
        .set({ requestedAt: new Date(Date.now() - 7_200_000), expiresAt: new Date(Date.now() - 1) })
        .where(eq(adminApprovals.id, id)),
    );
    expect(await access.approvals.approve(actor(decider), id, null)).toEqual({
      ok: false,
      code: 'not_pending',
    });
    expect(await access.approvals.reject(actor(decider), id, 'too late now')).toEqual({
      ok: false,
      code: 'not_pending',
    });
    expect(await access.approvals.cancel(actor(requester), id)).toEqual({
      ok: false,
      code: 'not_pending',
    });
    expect((await rowOf(id))?.status).toBe('pending');
  });

  test('reject needs a note; cancel is the requester’s, while pending', async () => {
    const rejected = await asked('reject');
    const result = await access.approvals.reject(actor(decider), rejected, 'not this week');
    expect(result.ok && result.approval.status).toBe('rejected');
    expect(await rowOf(rejected)).toMatchObject({
      decidedBy: decider.adminId,
      decisionNote: 'not this week',
    });
    expect(await auditOf(rejected)).toContain('approval.reject:approvals.decide');
    // Exactly: this executor has no onClosed, so nothing else is written for the approval.
    expect(await auditOf(rejected)).toEqual([
      `${executor.action}.request:users.suspend`,
      'approval.reject:approvals.decide',
    ]);

    const cancelled = await asked('cancel');
    expect(await access.approvals.cancel(actor(decider), cancelled)).toEqual({
      ok: false,
      code: 'not_found',
    });
    const done = await access.approvals.cancel(actor(requester), cancelled);
    expect(done.ok && done.approval.status).toBe('cancelled');
    expect(await rowOf(cancelled)).toMatchObject({ decidedBy: null });
    expect(await auditOf(cancelled)).toContain('approval.cancel:users.suspend');
    expect(await auditOf(cancelled)).toEqual([
      `${executor.action}.request:users.suspend`,
      'approval.cancel:users.suspend',
    ]);
    expect(await access.approvals.cancel(actor(requester), cancelled)).toEqual({
      ok: false,
      code: 'not_pending',
    });
  });

  test('the settled hook hears each committed request and decision, and nothing refused', async () => {
    const heard: string[] = [];
    const engine = createApprovalEngine({
      database,
      registry: access.approvalRegistry,
      settled: (event) => {
        heard.push(event.status);
        return Promise.reject(new Error('a hook that fails changes no answer'));
      },
    });
    const ask2 = (label: string) =>
      engine.request(actor(requester), {
        action: executor.action,
        targetId: target,
        change: { description: text(label), country: 'NG' },
        reason: 'a synthetic change for the approval test',
      });
    const first = await ask2('hook approve');
    const second = await ask2('hook reject');
    if (!first.ok || !second.ok) throw new Error('request refused');
    expect((await engine.approve(actor(decider), first.approvalId, null)).ok).toBe(true);
    // Asked after the first one changed the target, so its `before` is current.
    const third = await ask2('hook fail');
    if (!third.ok) throw new Error('request refused');
    expect((await engine.approve(actor(requester), second.approvalId, null)).ok).toBe(false);
    expect((await engine.reject(actor(decider), second.approvalId, 'not this one')).ok).toBe(true);
    mode = 'provider';
    try {
      expect(await engine.approve(actor(decider), third.approvalId, null)).toEqual({
        ok: false,
        code: 'provider_error',
        details: {},
      });
    } finally {
      mode = 'ok';
    }
    expect(heard).toEqual(['pending', 'pending', 'executed', 'pending', 'rejected', 'failed']);
  });

  test('P-0681: requestInTx files in the caller transaction, under its own permission; a rollback leaves nothing and no announcement; a requester without the permission is refused', async () => {
    const heard: string[] = [];
    const engine = createApprovalEngine({
      database,
      registry: access.approvalRegistry,
      settled: (event) => {
        heard.push(`${event.approvalId}:${event.status}`);
        return Promise.resolve();
      },
    });
    // The caller's own context, as a MOD-09 case decision's (`cases.claim`).
    const context = (who: Who) => ({
      actorKind: 'admin' as const,
      adminId: who.adminId,
      sessionId: who.sessionId,
      permissionKey: 'cases.claim',
      reason: 'a case decision files the change',
    });
    const input = (label: string) => ({
      action: executor.action,
      targetId: target,
      change: { description: text(label), country: 'NG' },
      reason: label,
    });
    const rolledBack = `in tx, rolled back ${run}`;
    await expect(
      withAuditedAdminTx(database, context(requester), async (tx, audit) => {
        await engine.requestInTx(tx, audit, actor(requester), input(rolledBack));
        throw new Error('the caller fails after the request');
      }),
    ).rejects.toThrow('the caller fails after the request');
    const [left] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_approvals WHERE reason = ${rolledBack}`);
    expect(left?.n).toBe(0);

    const filed = await withAuditedAdminTx(database, context(requester), (tx, audit) =>
      engine.requestInTx(tx, audit, actor(requester), input(`in tx, committed ${run}`)),
    );
    expect(heard).toEqual([]);
    await filed.afterCommit();
    expect(heard).toEqual([`${filed.approvalId}:pending`]);
    expect((await rowOf(filed.approvalId))?.status).toBe('pending');
    // The request row carries the request's permission, not the caller's.
    expect(await auditOf(filed.approvalId)).toEqual([`${executor.action}.request:users.suspend`]);
    expect((await engine.cancel(actor(requester), filed.approvalId)).ok).toBe(true);

    const refused = await withAuditedAdminTx(database, context(bare), (tx, audit) =>
      engine.requestInTx(tx, audit, actor(bare), input(`in tx, refused ${run}`)),
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProblemError);
    expect(refused).toMatchObject({ code: 'permission', details: { permission: 'users.suspend' } });
  });

  test('afterRequest runs inside the request, onClosed on reject and cancel only (TRX-122)', async () => {
    const hooked = (fail: boolean, reason: string) =>
      access.approvals.request(actor(requester), {
        action: hookExecutor.action,
        targetId: target,
        change: { fail },
        reason,
      });
    // A throw in afterRequest undoes the request: no approval row, no audit row.
    const failReason = `the hook refuses this one ${run}`;
    // The executor's ProblemError reaches the route, which answers it.
    await expect(hooked(true, failReason)).rejects.toMatchObject({ code: 'illegal_state' });
    const [left] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_approvals WHERE reason = ${failReason}`);
    expect(left?.n).toBe(0);

    const rejected = await hooked(false, 'the hook test, to be rejected');
    const cancelled = await hooked(false, 'the hook test, to be cancelled');
    const approved = await hooked(false, 'the hook test, to be approved');
    if (!rejected.ok || !cancelled.ok || !approved.ok) throw new Error('not asked');
    expect(
      hookCalls.filter((call) => call.hook === 'afterRequest').map((c) => c.approvalId),
    ).toEqual([rejected.approvalId, cancelled.approvalId, approved.approvalId]);

    const note = 'rejected by the hook test';
    expect((await access.approvals.reject(actor(decider), rejected.approvalId, note)).ok).toBe(
      true,
    );
    expect((await access.approvals.cancel(actor(requester), cancelled.approvalId)).ok).toBe(true);
    expect((await access.approvals.approve(actor(decider), approved.approvalId, null)).ok).toBe(
      true,
    );
    expect(hookCalls.filter((call) => call.hook === 'onClosed')).toEqual([
      { hook: 'onClosed', approvalId: rejected.approvalId, status: 'rejected', note },
      { hook: 'onClosed', approvalId: cancelled.approvalId, status: 'cancelled', note: null },
    ]);
  });

  // P-1404 (TRX-1179): the detail reads `approvals.read` on its own transaction, never on a second
  // connection of the same pool: on a pool of one connection it still answers. Before, that read
  // waited for the connection its own transaction held (the control: the race below times out).
  test('the detail reads approvals.read on its own transaction: one connection is enough', async () => {
    const approvalId = await asked('one connection');
    const one = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
    try {
      const engine = createApprovalEngine({ database: one, registry: access.approvalRegistry });
      // The reader neither asked nor may decide: only the `approvals.read` read shows it.
      const shown = await Promise.race([
        engine.get(reader.adminId, approvalId),
        new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 10_000)),
      ]);
      expect(shown === 'waiting' ? shown : (shown as { id?: string }).id).toBe(approvalId);
      // And one who holds nothing still gets the 404, on the same single connection.
      expect(await engine.get(bare.adminId, approvalId)).toMatchObject({
        ok: false,
        code: 'not_found',
      });
    } finally {
      await one.close();
    }
  });

  describe('over HTTP', () => {
    const call = (who: Who, method: string, path: string, body?: unknown) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          cookie: who.cookie,
          'cf-connecting-ip': '203.0.113.9',
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const ids = async (res: Response) =>
      ((await res.json()) as { items: { id: string }[] }).items.map((item) => item.id);

    test('waiting for me never lists a request the admin could not open (fail closed)', async () => {
      const nigeria = await asked('waiting NG');
      const ghana = await asked('waiting GH', { country: 'GH' });
      const named = await asked('waiting named', { approverId: otherDecider.adminId });
      const page = async (who: Who) => {
        const res = await call(
          who,
          'GET',
          `/approvals?tab=waiting&limit=100&requester_id=${requester.adminId}`,
        );
        return (await res.json()) as { items: { id: string }[]; has_more: boolean };
      };
      // Scoped to Ghana: the Nigerian request answers 404 when opened, so it is not listed;
      // the Ghanaian one is theirs to open, but no scope match is defined for a list yet.
      const scoped = await page(ghanaDecider);
      expect(scoped.items.map((item) => item.id)).not.toContain(nigeria);
      expect(scoped.items.map((item) => item.id)).not.toContain(ghana);
      expect(scoped.has_more).toBe(false);
      expect((await call(ghanaDecider, 'GET', `/approvals/${nigeria}`)).status).toBe(404);
      expect((await call(ghanaDecider, 'GET', `/approvals/${ghana}`)).status).toBe(200);
      // The decide key everywhere, the request's key only in Ghana: the same.
      const split = await page(splitDecider);
      expect(split.items.map((item) => item.id)).not.toContain(nigeria);
      expect(split.has_more).toBe(false);
      expect((await call(splitDecider, 'GET', `/approvals/${nigeria}`)).status).toBe(404);
      // In global scope: both, but not a request named to someone else.
      const global = (await page(decider)).items.map((item) => item.id);
      expect(global).toContain(nigeria);
      expect(global).toContain(ghana);
      expect(global).not.toContain(named);
      expect((await page(otherDecider)).items.map((item) => item.id)).toContain(named);
    });

    test('the tabs: mine, waiting for me, and all with approvals.read', async () => {
      const id = await asked('tabs');
      expect(
        await ids(
          await call(
            requester,
            'GET',
            `/approvals?tab=mine&limit=100&requester_id=${requester.adminId}`,
          ),
        ),
      ).toContain(id);
      expect(
        await ids(
          await call(
            decider,
            'GET',
            `/approvals?tab=waiting&limit=100&requester_id=${requester.adminId}`,
          ),
        ),
      ).toContain(id);
      expect(
        await ids(
          await call(
            requester,
            'GET',
            `/approvals?tab=waiting&limit=100&requester_id=${requester.adminId}`,
          ),
        ),
      ).not.toContain(id);
      expect(
        await ids(
          await call(
            bare,
            'GET',
            `/approvals?tab=waiting&limit=100&requester_id=${requester.adminId}`,
          ),
        ),
      ).not.toContain(id);
      expect(
        await ids(
          await call(
            reader,
            'GET',
            `/approvals?tab=all&limit=100&requester_id=${requester.adminId}`,
          ),
        ),
      ).toContain(id);
      const refused = await call(bare, 'GET', '/approvals?tab=all');
      expect(refused.status).toBe(403);
      const filtered = await ids(
        await call(reader, 'GET', '/approvals?tab=all&status=executed&limit=100'),
      );
      expect(filtered).not.toContain(id);
    });

    test('the detail: requester, deciders and readers see it with the target now; others 404', async () => {
      const id = await asked('detail');
      const res = await call(decider, 'GET', `/approvals/${id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        current: Record<string, unknown>;
        payload: { before: Record<string, unknown> };
        audit: { action: string }[];
      };
      expect(body.status).toBe('pending');
      expect(body.current).toEqual(body.payload.before);
      expect(body.audit.map((row) => row.action)).toEqual([`${executor.action}.request`]);
      expect((await call(requester, 'GET', `/approvals/${id}`)).status).toBe(200);
      expect((await call(reader, 'GET', `/approvals/${id}`)).status).toBe(200);
      expect((await call(bare, 'GET', `/approvals/${id}`)).status).toBe(404);
      expect((await call(ghanaDecider, 'GET', `/approvals/${id}`)).status).toBe(404);
    });

    type Detail = {
      can_decide: boolean;
      refusal: { reason: string; permission: string | null } | null;
    };
    const decision = async (who: Who, id: string) => {
      const res = await call(who, 'GET', `/approvals/${id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Detail;
      return [body.can_decide, body.refusal] as const;
    };

    test('the detail says whether the reader may approve it, and why not (GAP-MOD01-44)', async () => {
      const id = await asked('may decide');
      expect(await decision(decider, id)).toEqual([true, null]);
      expect(await decision(requester, id)).toEqual([
        false,
        { reason: 'requester', permission: null },
      ]);
      // A reader without the decide key: which permission is missing.
      expect(await decision(reader, id)).toEqual([
        false,
        { reason: 'permission', permission: 'approvals.decide' },
      ]);
      // Both keys, but only in Ghana: a Nigerian target is out of scope.
      const readsAndDecides = await role('readsdecides', ['approvals.read']);
      const decidesScoped = await role('decidesscoped', ['approvals.decide', 'users.suspend']);
      const scopedReader = await makeAdmin('scoped-reader', [
        { roleId: readsAndDecides },
        { roleId: decidesScoped, kind: 'country', value: 'GH' },
      ]);
      expect(await decision(scopedReader, id)).toEqual([
        false,
        { reason: 'scope', permission: null },
      ]);
      // Named to someone else: only a reader sees it, and learns why.
      const readsAll = await role('readsall', [
        'approvals.read',
        'approvals.decide',
        'users.suspend',
      ]);
      const readerDecider = await makeAdmin('reader-decider', [{ roleId: readsAll }]);
      const named = await asked('named elsewhere', { approverId: otherDecider.adminId });
      expect(await decision(readerDecider, named)).toEqual([
        false,
        { reason: 'named_approver', permission: null },
      ]);
      expect(await decision(otherDecider, named)).toEqual([true, null]);
      // Decided, or past its expiry before the job marks it.
      const cancelled = await asked('cancelled');
      await access.approvals.cancel(actor(requester), cancelled);
      expect(await decision(decider, cancelled)).toEqual([
        false,
        { reason: 'not_pending', permission: null },
      ]);
      const expired = await asked('expired');
      await withAdminTx(database, (tx) =>
        tx
          .update(adminApprovals)
          .set({ expiresAt: new Date(Date.now() - 60_000) })
          .where(eq(adminApprovals.id, expired)),
      );
      expect(await decision(decider, expired)).toEqual([
        false,
        { reason: 'not_pending', permission: null },
      ]);
      // A requester since deactivated: their request never runs (TRX-120).
      const leaverRole = await role('leaver', ['users.suspend']);
      const leaver = await makeAdmin('leaver', [{ roleId: leaverRole }]);
      const left = await access.approvals.request(actor(leaver), {
        action: executor.action,
        targetId: target,
        change: { description: text('leaver'), country: 'NG' },
        reason: 'a synthetic change for the approval test',
      });
      if (!left.ok) throw new Error(`request refused: ${left.code}`);
      await withAdminTx(database, (tx) =>
        tx
          .update(adminUsers)
          .set({ status: 'deactivated' })
          .where(eq(adminUsers.id, leaver.adminId)),
      );
      expect(await decision(decider, left.approvalId)).toEqual([
        false,
        { reason: 'not_pending', permission: null },
      ]);
      // A failed request may be approved again (a retry, GAP-MOD01-10 a).
      const failed = await asked('failed then retried');
      mode = 'provider';
      try {
        await access.approvals.approve(actor(decider), failed, null);
      } finally {
        mode = 'ok';
      }
      expect((await rowOf(failed))?.status).toBe('failed');
      expect(await decision(otherDecider, failed)).toEqual([true, null]);
      // An action that bars this admin (as rule 42 does for their own account).
      const barred: ApprovalExecutor<Change> = {
        ...executor,
        action: `test_${run}.barred`,
        barred: (_tx, adminId) => Promise.resolve(adminId === readerDecider.adminId),
      };
      access.approvalRegistry.register(barred);
      const result = await access.approvals.request(actor(requester), {
        action: barred.action,
        targetId: target,
        change: { description: text('barred'), country: 'NG' },
        reason: 'a synthetic change for the approval test',
      });
      if (!result.ok) throw new Error(`request refused: ${result.code}`);
      expect(await decision(readerDecider, result.approvalId)).toEqual([
        false,
        { reason: 'not_eligible', permission: null },
      ]);
    });

    test('the list sorts by request or expiry time, either way (GAP-MOD01-45)', async () => {
      const first = await asked('sort one');
      const second = await asked('sort two');
      // Expiry runs the other way from the request time.
      for (const [id, minutes] of [
        [first, 120],
        [second, 60],
      ] as const) {
        await withAdminTx(database, (tx) =>
          tx
            .update(adminApprovals)
            .set({ expiresAt: new Date(Date.now() + minutes * 60_000) })
            .where(eq(adminApprovals.id, id)),
        );
      }
      const order = async (sort: string) =>
        (
          await ids(await call(requester, 'GET', `/approvals?tab=mine&limit=100&sort=${sort}`))
        ).filter((id) => id === first || id === second);
      expect(await order('requested_at:asc')).toEqual([first, second]);
      expect(await order('requested_at:desc')).toEqual([second, first]);
      expect(await order('requested_at')).toEqual([second, first]);
      // A bare field takes its first listed direction: `expires_at` soonest first.
      expect(await order('expires_at')).toEqual([second, first]);
      expect(await order('expires_at:asc')).toEqual([second, first]);
      expect(await order('expires_at:desc')).toEqual([first, second]);
      expect((await call(requester, 'GET', '/approvals?tab=mine&sort=reason:asc')).status).toBe(
        422,
      );
    });

    test('the list filters by requester, target type and request time (GAP-MOD01-46)', async () => {
      const id = await asked('filters');
      const [row] = await database.db
        .select({ requestedAt: adminApprovals.requestedAt })
        .from(adminApprovals)
        .where(eq(adminApprovals.id, id));
      const at = row!.requestedAt.getTime();
      const listed = async (query: string) =>
        ids(await call(reader, 'GET', `/approvals?tab=all&limit=100&${query}`));
      expect(await listed(`requester_id=${requester.adminId}`)).toContain(id);
      expect(await listed(`requester_id=${decider.adminId}`)).not.toContain(id);
      expect(await listed('target_type=admin_role')).toContain(id);
      expect(await listed('target_type=admin_user')).not.toContain(id);
      const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
      // From inclusive, to exclusive.
      expect(await listed(`from=${iso(at)}&to=${iso(at + 1)}`)).toContain(id);
      expect(await listed(`from=${iso(at + 1)}`)).not.toContain(id);
      expect(await listed(`to=${iso(at)}`)).not.toContain(id);
      const backwards = await call(
        reader,
        'GET',
        `/approvals?tab=all&from=${iso(at)}&to=${iso(at)}`,
      );
      expect(backwards.status).toBe(422);
    });

    test('the waiting count is the waiting list (GAP-MOD01-48)', async () => {
      const count = async (who: Who) => {
        const res = await call(who, 'GET', '/approvals/count?tab=waiting');
        expect(res.status).toBe(200);
        return ((await res.json()) as { count: number }).count;
      };
      const before = await count(otherDecider);
      let listed = 0;
      for (let cursor: string | null = ''; cursor !== null;) {
        const res = await call(
          otherDecider,
          'GET',
          `/approvals?tab=waiting&limit=100${cursor ? `&cursor=${cursor}` : ''}`,
        );
        const body = (await res.json()) as { items: unknown[]; next_cursor: string | null };
        listed += body.items.length;
        cursor = body.next_cursor;
      }
      expect(before).toBe(listed);
      await asked('counted');
      expect(await count(otherDecider)).toBe(before + 1);
      expect(await count(bare)).toBe(0);
      expect((await call(decider, 'GET', '/approvals/count?tab=mine')).status).toBe(422);
    });

    test('approve, reject and cancel over the routes, with their guards', async () => {
      const id = await asked('routes');
      expect((await call(bare, 'POST', `/approvals/${id}/approve`, {})).status).toBe(403);
      // A decider who asked: past the guard, refused by rule 32.
      const own = await access.approvals.request(actor(decider), {
        action: executor.action,
        targetId: target,
        change: { description: text('own request'), country: 'NG' },
        reason: 'a synthetic change for the approval test',
      });
      if (!own.ok) throw new Error(own.code);
      const self = await call(decider, 'POST', `/approvals/${own.approvalId}/approve`, {});
      expect(self.status).toBe(403);
      expect(((await self.json()) as { reason: string }).reason).toBe('approval_self');
      const ok = await call(decider, 'POST', `/approvals/${id}/approve`, { note: 'fine by me' });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { status: string }).status).toBe('executed');

      const rejected = await asked('routes reject');
      const short = await call(decider, 'POST', `/approvals/${rejected}/reject`, { note: 'no' });
      expect(short.status).toBe(422);
      const rejectedRes = await call(decider, 'POST', `/approvals/${rejected}/reject`, {
        note: 'not this one',
      });
      expect(((await rejectedRes.json()) as { status: string }).status).toBe('rejected');
      // The refused short note wrote nothing; the reject wrote exactly its row.
      expect(await auditOf(rejected)).toEqual([
        `${executor.action}.request:users.suspend`,
        'approval.reject:approvals.decide',
      ]);

      const cancelled = await asked('routes cancel');
      const res = await call(requester, 'POST', `/approvals/${cancelled}/cancel`);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { status: string }).status).toBe('cancelled');
      expect(await auditOf(cancelled)).toEqual([
        `${executor.action}.request:users.suspend`,
        'approval.cancel:users.suspend',
      ]);
    });

    test('a decision needs a fresh step-up (rule 6)', async () => {
      const id = await asked('step-up');
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date(Date.now() - 24 * 3_600_000) })
          .where(and(eq(adminSessions.id, otherDecider.sessionId))),
      );
      const res = await call(otherDecider, 'POST', `/approvals/${id}/approve`, {});
      expect(res.status).toBe(403);
      expect(((await res.json()) as { reason: string }).reason).toBe('reauth_required');
      expect((await rowOf(id))?.status).toBe('pending');
    });
  });
});

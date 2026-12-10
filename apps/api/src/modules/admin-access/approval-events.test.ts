import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminNotifications,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AdminEventInput } from '../../platform/realtime';
import { approvalTitle, createAdminAccess, type AdminAccess } from './index';
import { createApprovalAnnouncer } from './infrastructure/approval-announcer';

// `MOD-01-API-07-followup-approval-events` (TRX-116): the approval events and bell rows sent
// from the engine's `settled` hook.

const url = process.env.ADMIN_DATABASE_URL;

describe('approval titles (en, at write time)', () => {
  test('a labelled action, each status word, and the key when there is no label', () => {
    expect(approvalTitle('grant.create', 'pending')).toBe('Approval needed: Grant a role');
    expect(approvalTitle('role.permissions.set', 'executed')).toBe(
      "Request done: Change a role's permissions",
    );
    expect(approvalTitle('grant.revoke', 'rejected')).toBe(
      'Request rejected: Remove a role from an admin',
    );
    expect(approvalTitle('role.clone', 'cancelled')).toBe('Request cancelled: Copy a role');
    expect(approvalTitle('role.retire', 'failed')).toBe('Request failed: Retire a role');
    expect(approvalTitle('role.restore', 'expired')).toBe('Request expired: Restore a role');
    expect(approvalTitle('users.ban', 'pending')).toBe('Approval needed: users.ban');
    expect([...approvalTitle(`x.${'y'.repeat(200)}`, 'pending')]).toHaveLength(120);
  });
});

describe.skipIf(!url)('approval events and notifications on PostgreSQL (TRX-116)', () => {
  let database: Database;
  let access: AdminAccess;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  /** Every event published, as [admin, event]. */
  const sent: [string, AdminEventInput][] = [];
  let failFor: string | null = null;

  interface Who {
    adminId: string;
    sessionId: string;
  }

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `e_${key}_${letters}`,
          name: `Events ${key}`,
          description: 'A role made by the approval events test',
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
    grants: { roleId: string; country?: string }[] = [],
    status: 'active' | 'suspended' = 'active',
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Events Admin',
          displayName: label,
          status,
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      for (const grant of grants) {
        await tx.insert(adminUserRoles).values({
          adminId: id,
          roleId: grant.roleId,
          ...(grant.country ? { scopeKind: 'country' as const, scopeValue: grant.country } : {}),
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
    admins.push(adminId);
    if (status !== 'active') return { adminId, sessionId: '' };
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
    });
    return { adminId, sessionId: issued.sessionId };
  };

  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.12', userAgent: 'approval-events-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  let manager: Who;
  let decider: Who;
  let otherDecider: Who;
  let scopedDecider: Who;
  let suspendedDecider: Who;
  let decidesInCountry: Who;
  let plain = '';
  let decidesRole = '';

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({
      appEnv: 'local',
      database,
      approvalEvents: async (adminId, event) => {
        if (adminId === failFor) throw new Error('relay down');
        sent.push([adminId, event]);
      },
    });
    const manages = await role('manages', ['roles.manage', 'roles.read']);
    const decides = await role('decides', ['approvals.decide', 'roles.manage', 'roles.read']);
    decidesRole = decides;
    // users.read can be held in a country; with approvals.decide global, roles.manage there.
    const decidesOnly = await role('decideonly', ['approvals.decide']);
    const scopedManage = await role('scopedmanage', ['roles.manage', 'users.read']);
    plain = await role('plain', ['users.read']);
    manager = await makeAdmin('manager', [{ roleId: decides }]);
    decider = await makeAdmin('decider', [{ roleId: decides }]);
    otherDecider = await makeAdmin('decider-two', [{ roleId: decides }]);
    scopedDecider = await makeAdmin('decider-scoped', [
      { roleId: decidesOnly },
      { roleId: scopedManage, country: 'NG' },
    ]);
    suspendedDecider = await makeAdmin('decider-suspended', [{ roleId: decides }], 'suspended');
    // Decides only in Nigeria, manages everywhere: not a global decider.
    decidesInCountry = await makeAdmin('decider-in-country', [
      { roleId: decidesOnly, country: 'NG' },
      { roleId: manages },
    ]);
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminNotifications).where(inArray(adminNotifications.adminId, admins));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roleIds));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  const REASON = 'a synthetic change for the events test';

  /** Asks for a grant of the plain role to a new admin; optionally names the approver. */
  const askGrant = async (approverId?: string) => {
    const subject = await makeAdmin(`subject-${admins.length}`);
    const asked = await access.approvals.request(actor(manager), {
      action: 'grant.create',
      targetId: subject.adminId,
      change: { role_id: plain, scope_kind: 'global', scope_value: null, expires_at: null },
      reason: REASON,
      ...(approverId ? { approverId } : {}),
    });
    if (!asked.ok) throw new Error(asked.code);
    return asked.approvalId;
  };

  const eventsFor = (approvalId: string) =>
    sent.filter(([, event]) => (event.data as { approval_id?: string }).approval_id === approvalId);

  const bellFor = (approvalId: string) =>
    database.db
      .select({
        adminId: adminNotifications.adminId,
        type: adminNotifications.type,
        title: adminNotifications.title,
        body: adminNotifications.body,
        link: adminNotifications.link,
        dedupeKey: adminNotifications.dedupeKey,
      })
      .from(adminNotifications)
      .where(eq(adminNotifications.link, `/access/approvals/${approvalId}`));

  test('a request goes to global deciders with both keys: never the requester, scoped or suspended', async () => {
    const id = await askGrant();
    const events = eventsFor(id);
    const to = events.map(([adminId]) => adminId);
    expect(to).toContain(decider.adminId);
    expect(to).toContain(otherDecider.adminId);
    for (const excluded of [manager, scopedDecider, suspendedDecider, decidesInCountry]) {
      expect(to).not.toContain(excluded.adminId);
    }
    const [, event] = events.find(([adminId]) => adminId === decider.adminId) ?? [];
    expect(event?.type).toBe('approval.created');
    expect(event?.permission).toBeNull();
    // Ids and the expiry only: never the payload or the reason.
    expect(Object.keys(event?.data as object).sort()).toEqual([
      'action',
      'approval_id',
      'expires_at',
      'permission_key',
    ]);
    expect(event?.data).toMatchObject({ action: 'grant.create', permission_key: 'roles.manage' });
    expect(JSON.stringify(event?.data)).not.toContain(REASON);
    const bell = await bellFor(id);
    expect(bell.map((row) => row.adminId).sort()).toEqual([...to].sort());
    expect(bell.find((row) => row.adminId === decider.adminId)).toEqual({
      adminId: decider.adminId,
      type: 'approval.requested',
      title: 'Approval needed: Grant a role',
      body: null,
      link: `/access/approvals/${id}`,
      dedupeKey: `approval:${id}:pending`,
    });
  });

  test('a named approver is the only one told', async () => {
    const id = await askGrant(otherDecider.adminId);
    expect(eventsFor(id).map(([adminId]) => adminId)).toEqual([otherDecider.adminId]);
    expect((await bellFor(id)).map((row) => row.adminId)).toEqual([otherDecider.adminId]);

    // Suspended after the request was made: the hook tells nobody.
    const later = await makeAdmin('decider-later', [{ roleId: decidesRole }]);
    const named = await askGrant(later.adminId);
    await withAdminTx(database, (tx) =>
      tx.update(adminUsers).set({ status: 'suspended' }).where(eq(adminUsers.id, later.adminId)),
    );
    sent.length = 0;
    await createApprovalAnnouncer({
      database,
      publishToAdmin: async (adminId, event) => {
        sent.push([adminId, event]);
      },
    })({ approvalId: named, permissionKey: 'roles.manage', status: 'pending' });
    expect(eventsFor(named)).toHaveLength(0);
  });

  test('approved and executed: the requester and the decider are told, with the status only', async () => {
    const id = await askGrant(decider.adminId);
    sent.length = 0;
    expect((await access.approvals.approve(actor(decider), id, null)).ok).toBe(true);
    const events = eventsFor(id);
    expect(events.map(([adminId]) => adminId).sort()).toEqual(
      [manager.adminId, decider.adminId].sort(),
    );
    for (const [, event] of events) {
      expect(event).toEqual({
        type: 'approval.decided',
        data: { approval_id: id, status: 'executed' },
        permission: null,
      });
    }
    const decided = (await bellFor(id)).filter((row) => row.type === 'approval.decided');
    expect(decided.map((row) => row.adminId).sort()).toEqual(
      [manager.adminId, decider.adminId].sort(),
    );
    expect(decided[0]).toMatchObject({
      title: 'Request done: Grant a role',
      dedupeKey: `approval:${id}:executed`,
    });
  });

  test("the status announced is the one the hook was given, not the row's status now", async () => {
    const id = await askGrant(decider.adminId);
    expect((await access.approvals.approve(actor(decider), id, null)).ok).toBe(true);
    // The row reads `executed` now; a hook for `approved` still says `approved`.
    sent.length = 0;
    await createApprovalAnnouncer({
      database,
      publishToAdmin: async (adminId, event) => {
        sent.push([adminId, event]);
      },
    })({ approvalId: id, permissionKey: 'roles.manage', status: 'approved' });
    expect(eventsFor(id).map(([, event]) => event.data)).toEqual([
      { approval_id: id, status: 'approved' },
      { approval_id: id, status: 'approved' },
    ]);
    const keys = (await bellFor(id)).map((row) => row.dedupeKey);
    expect(keys).toContain(`approval:${id}:approved`);
    expect(keys).toContain(`approval:${id}:executed`);
  });

  test('rejected and cancelled are told the same way', async () => {
    const rejected = await askGrant();
    expect(
      (await access.approvals.reject(actor(decider), rejected, 'not this one, sorry')).ok,
    ).toBe(true);
    expect(
      eventsFor(rejected).filter(([, event]) => event.type === 'approval.decided'),
    ).toHaveLength(2);
    const cancelled = await askGrant();
    expect((await access.approvals.cancel(actor(manager), cancelled)).ok).toBe(true);
    const told = eventsFor(cancelled).filter(([, event]) => event.type === 'approval.decided');
    // The requester decided it: told once.
    expect(told.map(([adminId]) => adminId)).toEqual([manager.adminId]);
    expect(told[0]?.[1].data).toEqual({ approval_id: cancelled, status: 'cancelled' });
    const bell = (await bellFor(cancelled)).filter((row) => row.type === 'approval.decided');
    expect(bell).toEqual([
      expect.objectContaining({
        adminId: manager.adminId,
        title: 'Request cancelled: Grant a role',
      }),
    ]);
  });

  test('a repeated hook writes no second bell row; a failed publish stops neither the others nor the answer', async () => {
    const id = await askGrant();
    const announce = createApprovalAnnouncer({
      database,
      publishToAdmin: async (adminId) => {
        if (adminId === decider.adminId) throw new Error('relay down');
        sent.push([
          adminId,
          { type: 'approval.created', data: { approval_id: id }, permission: null },
        ]);
      },
    });
    const before = (await bellFor(id)).length;
    await announce({ approvalId: id, permissionKey: 'roles.manage', status: 'pending' });
    expect(await bellFor(id)).toHaveLength(before);
    expect(eventsFor(id).filter(([adminId]) => adminId === otherDecider.adminId)).toHaveLength(2);
    // The engine's answer does not depend on the hook.
    failFor = decider.adminId;
    try {
      const asked = await access.approvals.request(actor(manager), {
        action: 'grant.create',
        targetId: (await makeAdmin('subject-fail')).adminId,
        change: { role_id: plain, scope_kind: 'global', scope_value: null, expires_at: null },
        reason: REASON,
      });
      expect(asked.ok).toBe(true);
      if (asked.ok) {
        expect(eventsFor(asked.approvalId).map(([adminId]) => adminId)).toContain(
          otherDecider.adminId,
        );
      }
    } finally {
      failFor = null;
    }
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from './index';
import {
  CANCELLED_REASON,
  EXPIRED_REASON,
  parseDeviceChange,
  REGISTER_ACTION,
} from './infrastructure/admin-devices';
import { sessionCookie } from './infrastructure/session-cookie';
import { createSignInRepository } from './infrastructure/signin-repository';

// MOD-01-API-09 (b): trusted devices ([ADM A03]; TRX-122). Registration through an approval,
// with the engine's `afterRequest` and `onClosed` hooks; approval, rejection, cancellation and
// lapse; the list's scope; revocation without approval; `last_used_at` at sign-in. Enforcement
// and device certificates are not built (GAP-MOD01-34).

const url = process.env.ADMIN_DATABASE_URL;

describe('parseDeviceChange', () => {
  const factor = '0193b0a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b';
  test('keeps a passkey id, a trimmed label and a known platform', () => {
    expect(
      parseDeviceChange({ mfa_factor_id: factor, label: '  Work laptop ', platform: 'macos' }),
    ).toEqual({ mfa_factor_id: factor, label: 'Work laptop', platform: 'macos' });
  });
  test('refuses anything else', () => {
    expect(parseDeviceChange(null)).toBeNull();
    expect(parseDeviceChange('x')).toBeNull();
    expect(parseDeviceChange({ mfa_factor_id: 'x', label: 'a', platform: 'macos' })).toBeNull();
    expect(parseDeviceChange({ mfa_factor_id: factor, label: 3, platform: 'macos' })).toBeNull();
    expect(parseDeviceChange({ mfa_factor_id: factor, label: '  ', platform: 'macos' })).toBeNull();
    expect(
      parseDeviceChange({ mfa_factor_id: factor, label: 'a'.repeat(61), platform: 'macos' }),
    ).toBeNull();
    expect(parseDeviceChange({ mfa_factor_id: factor, label: 'a', platform: 'beos' })).toBeNull();
  });
});

describe.skipIf(!url)('trusted devices on PostgreSQL (MOD-01-API-09 (b))', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const REASON = 'a synthetic device for the trusted devices test';

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `d_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'A role made by the trusted devices test',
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

  const makeAdmin = async (label: string, roles: string[] = []): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Device Admin',
          displayName: `${label} ${letters}`.slice(0, 40),
          status: 'active',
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

  /** A passkey of the admin; unconfirmed or revoked when asked. */
  const passkey = async (
    who: Who,
    state: 'confirmed' | 'unconfirmed' | 'revoked' = 'confirmed',
  ) => {
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminMfaFactors)
        .values({
          adminId: who.adminId,
          kind: 'webauthn',
          label: 'test passkey',
          webauthnCredentialId: new Uint8Array(randomBytes(16)),
          webauthnPublicKey: new Uint8Array(randomBytes(32)),
          webauthnSignCount: 0,
          ...(state === 'unconfirmed' ? {} : { confirmedAt: new Date() }),
          ...(state === 'revoked' ? { revokedAt: new Date() } : {}),
        })
        .returning({ id: adminMfaFactors.id }),
    );
    return row?.id ?? '';
  };

  const totpOf = async (who: Who) =>
    (
      await database.db
        .select({ id: adminMfaFactors.id })
        .from(adminMfaFactors)
        .where(and(eq(adminMfaFactors.adminId, who.adminId), eq(adminMfaFactors.kind, 'totp')))
    )[0]?.id ?? '';

  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.40', userAgent: 'trusted-devices-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  const register = (who: Who, factorId: string, label = 'Work laptop') =>
    access.adminDevices.register(actor(who), {
      mfa_factor_id: factorId,
      label,
      platform: 'macos',
      reason: REASON,
    });

  const device = async (deviceId: string) =>
    (
      await database.db.execute<{
        admin_id: string;
        approved_by: string | null;
        approval_id: string | null;
        registered_ip: string | null;
        rejected_at: Date | null;
        reject_reason: string | null;
        revoked_at: Date | null;
        revoked_by: string | null;
        last_used_at: Date | null;
      }>(sql`
        SELECT admin_id::text AS admin_id, approved_by::text AS approved_by,
               approval_id::text AS approval_id, host(registered_ip) AS registered_ip,
               rejected_at, reject_reason, revoked_at, revoked_by::text AS revoked_by, last_used_at
        FROM admin_trusted_devices WHERE id = ${deviceId}::uuid`)
    )[0];

  const statusOf = async (who: Who, deviceId: string) => {
    const page = await access.adminDevices.list(
      who.adminId,
      { limit: 50, sort: 'registered_at:desc' },
      {},
    );
    if ('ok' in page) throw new Error('list refused');
    return page.items.find((item) => item.id === deviceId)?.status;
  };

  const deviceAudit = async (deviceId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log
        WHERE target_type = 'admin_trusted_device' AND target_id = ${deviceId}
        ORDER BY created_at, id`)
    ).map((row) => row.action);

  /** The newest audit chain position; rows written after it have a higher `chain_seq`. */
  const chainNow = async () =>
    (
      await database.db.execute<{ seq: string | null }>(sql`
        SELECT max(chain_seq)::text AS seq FROM admin_audit_log`)
    )[0]?.seq ?? '0';

  /** Every action an admin wrote after a chain position, in chain order. */
  const auditSince = async (adminId: string, seq: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log
        WHERE admin_id = ${adminId}::uuid AND chain_seq > ${seq}::bigint
        ORDER BY chain_seq`)
    ).map((row) => row.action);

  let owner: Who;
  let other: Who;
  let decider: Who;
  let manager: Who;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    const decides = await role('decides', ['approvals.decide', 'admins.manage', 'approvals.read']);
    const manages = await role('manages', ['admins.manage']);
    owner = await makeAdmin('owner');
    other = await makeAdmin('other');
    decider = await makeAdmin('decider', [decides]);
    manager = await makeAdmin('manager', [manages]);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: {
          readMe: access.readMe,
          approvals: access.approvals,
          adminDevices: access.adminDevices,
        },
      },
    });
  });

  afterAll(async () => {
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

  test('registration: step-up, own confirmed passkey, then a pending row with its request', async () => {
    const key = await passkey(owner);
    // Without a recent second step: refused before anything is read.
    const stale = await makeAdmin('stale');
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date(0) })
        .where(eq(adminSessions.id, stale.sessionId)),
    );
    expect(await register(stale, await passkey(stale))).toMatchObject({
      ok: false,
      code: 'reauth_required',
    });
    // Not a passkey of theirs, a TOTP factor, an unconfirmed or revoked passkey: a field error.
    for (const factor of [
      key,
      await totpOf(other),
      await passkey(other, 'unconfirmed'),
      await passkey(other, 'revoked'),
    ]) {
      expect(await register(other, factor)).toMatchObject({
        ok: false,
        code: 'validation',
        details: {
          errors: [expect.objectContaining({ path: 'mfa_factor_id', code: 'not_allowed' })],
        },
      });
    }

    const beforeRequest = await chainNow();
    const asked = await register(owner, key);
    if (!asked.ok) throw new Error(`not asked: ${asked.code}`);
    expect(await auditSince(owner.adminId, beforeRequest)).toEqual([`${REGISTER_ACTION}.request`]);
    const row = await device(asked.deviceId);
    expect(row).toMatchObject({
      admin_id: owner.adminId,
      approved_by: null,
      approval_id: asked.approvalId,
      registered_ip: '203.0.113.40',
      revoked_at: null,
    });
    expect(await statusOf(owner, asked.deviceId)).toBe('pending');
    expect(await deviceAudit(asked.deviceId)).toEqual([`${REGISTER_ACTION}.request`]);
    // The same passkey again, while it waits: a duplicate.
    expect(await register(owner, key)).toMatchObject({ ok: false, code: 'duplicate' });

    // The owner cannot approve their own request (rule 32); a second admin does.
    expect(await access.approvals.approve(actor(owner), asked.approvalId, null)).toMatchObject({
      ok: false,
    });
    const approved = await access.approvals.approve(actor(decider), asked.approvalId, null);
    expect(approved.ok).toBe(true);
    expect(await device(asked.deviceId)).toMatchObject({ approved_by: decider.adminId });
    expect(await statusOf(owner, asked.deviceId)).toBe('active');
    expect(await deviceAudit(asked.deviceId)).toEqual([
      `${REGISTER_ACTION}.request`,
      REGISTER_ACTION,
    ]);
    expect(
      (
        await database.db.execute<{ action: string }>(sql`
          SELECT action FROM admin_audit_log WHERE approval_id = ${asked.approvalId}::uuid
          ORDER BY chain_seq`)
      ).map((row) => row.action),
    ).toEqual([
      `${REGISTER_ACTION}.request`,
      'approval.approve',
      REGISTER_ACTION,
      'approval.execute',
    ]);
    // An approved device's passkey cannot be registered again.
    expect(await register(owner, key)).toMatchObject({ ok: false, code: 'duplicate' });
  });

  test('approval refuses a passkey revoked while the request waited', async () => {
    const key = await passkey(owner);
    const asked = await register(owner, key, 'Revoked meanwhile');
    if (!asked.ok) throw new Error('not asked');
    await withAdminTx(database, (tx) =>
      tx.update(adminMfaFactors).set({ revokedAt: new Date() }).where(eq(adminMfaFactors.id, key)),
    );
    expect(await access.approvals.approve(actor(decider), asked.approvalId, null)).toMatchObject({
      ok: false,
      code: 'illegal_state',
      details: { cause: 'passkey_unusable' },
    });
    expect(await device(asked.deviceId)).toMatchObject({ approved_by: null });
  });

  test('rejection and cancellation close the row and free the passkey', async () => {
    const key = await passkey(owner);
    const first = await register(owner, key, 'Rejected one');
    if (!first.ok) throw new Error('not asked');
    const note = 'not a device we issued to this admin';
    const beforeReject = await chainNow();
    expect((await access.approvals.reject(actor(decider), first.approvalId, note)).ok).toBe(true);
    // The rejection writes exactly these, both by the decider (App. E).
    expect(await auditSince(decider.adminId, beforeReject)).toEqual([
      'approval.reject',
      'admin.device.reject',
    ]);
    expect(await device(first.deviceId)).toMatchObject({
      reject_reason: note,
      revoked_by: decider.adminId,
    });
    expect((await device(first.deviceId))?.rejected_at).not.toBeNull();
    // Closed rows are never live: `revoked_at` is what live-device reads go by.
    expect((await device(first.deviceId))?.revoked_at).not.toBeNull();
    expect(await statusOf(owner, first.deviceId)).toBe('rejected');
    expect(await deviceAudit(first.deviceId)).toEqual([
      `${REGISTER_ACTION}.request`,
      'admin.device.reject',
    ]);

    const second = await register(owner, key, 'Cancelled one');
    if (!second.ok) throw new Error('freed passkey not asked');
    const beforeCancel = await chainNow();
    expect((await access.approvals.cancel(actor(owner), second.approvalId)).ok).toBe(true);
    expect(await auditSince(owner.adminId, beforeCancel)).toEqual([
      'approval.cancel',
      'admin.device.cancel',
    ]);
    expect(await device(second.deviceId)).toMatchObject({
      reject_reason: CANCELLED_REASON,
      revoked_by: owner.adminId,
    });
    expect(await statusOf(owner, second.deviceId)).toBe('cancelled');
    expect((await device(second.deviceId))?.revoked_at).not.toBeNull();
    expect(await deviceAudit(second.deviceId)).toEqual([
      `${REGISTER_ACTION}.request`,
      'admin.device.cancel',
    ]);
  });

  test('a request that lapses shows as expired and is closed when the passkey is asked again', async () => {
    const key = await passkey(owner);
    const first = await register(owner, key, 'Lapsed one');
    if (!first.ok) throw new Error('not asked');
    await withAdminTx(database, (tx) =>
      tx.execute(sql`
        UPDATE admin_approvals
        SET requested_at = now() - interval '3 hours', expires_at = now() - interval '1 hour'
        WHERE id = ${first.approvalId}::uuid`),
    );
    expect(await statusOf(owner, first.deviceId)).toBe('expired');
    const second = await register(owner, key, 'After the lapse');
    expect(second.ok).toBe(true);
    expect(await device(first.deviceId)).toMatchObject({ reject_reason: EXPIRED_REASON });
    expect(await statusOf(owner, first.deviceId)).toBe('expired');
  });

  test('the list: own devices for anyone, everyone with admins.manage', async () => {
    const mine = await access.adminDevices.list(
      other.adminId,
      { limit: 50, sort: 'registered_at:desc' },
      {},
    );
    if ('ok' in mine) throw new Error('refused');
    expect(mine.items.every((item) => item.admin.id === other.adminId)).toBe(true);
    expect(
      await access.adminDevices.list(
        other.adminId,
        { limit: 50, sort: 'registered_at:desc' },
        { adminId: owner.adminId },
      ),
    ).toMatchObject({ ok: false, code: 'permission' });
    const managed = await access.adminDevices.list(
      manager.adminId,
      { limit: 50, sort: 'registered_at:desc' },
      { adminId: owner.adminId, status: 'active' },
    );
    if ('ok' in managed) throw new Error('refused');
    expect(managed.items.length).toBeGreaterThan(0);
    expect(
      managed.items.every((item) => item.admin.id === owner.adminId && item.status === 'active'),
    ).toBe(true);
    const all = await access.adminDevices.list(
      manager.adminId,
      { limit: 1, sort: 'registered_at:desc' },
      {},
    );
    if ('ok' in all) throw new Error('refused');
    expect(all.items).toHaveLength(1);
    expect(all.next_cursor).not.toBeNull();
  });

  test('revocation: at once, by the owner or a manager, only of an active device', async () => {
    const active = async (label: string) => {
      const asked = await register(owner, await passkey(owner), label);
      if (!asked.ok) throw new Error('not asked');
      await access.approvals.approve(actor(decider), asked.approvalId, null);
      return asked.deviceId;
    };
    const ownDevice = await active('Revoked by owner');
    const managed = await active('Revoked by manager');
    const pending = await register(owner, await passkey(owner), 'Still pending');
    if (!pending.ok) throw new Error('not asked');

    // Someone else's device, without admins.manage: not found.
    expect(await access.adminDevices.revoke(actor(other), ownDevice, REASON)).toMatchObject({
      ok: false,
      code: 'not_found',
    });
    expect(
      await access.adminDevices.revoke(actor(other), crypto.randomUUID(), REASON),
    ).toMatchObject({ ok: false, code: 'not_found' });
    const beforeRevoke = await chainNow();
    const revoked = await access.adminDevices.revoke(actor(owner), ownDevice, REASON);
    expect(revoked).toMatchObject({ ok: true, device: { status: 'revoked' } });
    expect(await device(ownDevice)).toMatchObject({ revoked_by: owner.adminId });
    expect(await deviceAudit(ownDevice)).toContain('admin.device.revoke');
    // MOD-01 API gate item 3: everything the revocation wrote, exactly.
    expect(await auditSince(owner.adminId, beforeRevoke)).toEqual(['admin.device.revoke']);
    expect(await deviceAudit(ownDevice)).toEqual([
      `${REGISTER_ACTION}.request`,
      REGISTER_ACTION,
      'admin.device.revoke',
    ]);
    // Again: not active any more.
    expect(await access.adminDevices.revoke(actor(owner), ownDevice, REASON)).toMatchObject({
      ok: false,
      code: 'illegal_state',
      details: { cause: 'not_active' },
    });
    expect(await access.adminDevices.revoke(actor(manager), managed, REASON)).toMatchObject({
      ok: true,
    });
    expect(await device(managed)).toMatchObject({ revoked_by: manager.adminId });
    // A pending one is cancelled through its request.
    expect(await access.adminDevices.revoke(actor(owner), pending.deviceId, REASON)).toMatchObject({
      ok: false,
      code: 'illegal_state',
      details: { cause: 'pending', approval_id: pending.approvalId },
    });
    // Without step-up.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date(0) })
        .where(eq(adminSessions.id, manager.sessionId)),
    );
    expect(
      await access.adminDevices.revoke(actor(manager), pending.deviceId, REASON),
    ).toMatchObject({ ok: false, code: 'reauth_required' });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, manager.sessionId)),
    );
  });

  test('a sign-in with the passkey stamps last_used_at on its approved device only', async () => {
    const key = await passkey(owner);
    const asked = await register(owner, key, 'Signs in');
    if (!asked.ok) throw new Error('not asked');
    const repository = createSignInRepository(database);
    const signIn = (at: Date) =>
      repository.completeSignIn({
        caller: { ip: '203.0.113.40', userAgent: 'trusted-devices-test', requestId: run },
        adminId: owner.adminId,
        sessionId: owner.sessionId,
        factorId: key,
        action: 'admin.session.create',
        at,
      });
    await signIn(new Date());
    expect((await device(asked.deviceId))?.last_used_at).toBeNull();
    await access.approvals.approve(actor(decider), asked.approvalId, null);
    const at = new Date(Date.now() - 1000);
    await signIn(at);
    expect(new Date((await device(asked.deviceId))?.last_used_at ?? 0).getTime()).toBe(
      at.getTime(),
    );
  });

  describe('the routes', () => {
    const call = (who: Who, method: string, path: string, body?: unknown) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          cookie: who.cookie,
          'cf-connecting-ip': '203.0.113.41',
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    test('register, list and revoke over HTTP', async () => {
      const asked = await call(other, 'POST', '/admin-devices', {
        mfa_factor_id: await passkey(other),
        label: 'Phone',
        platform: 'ios',
        reason: REASON,
      });
      expect(asked.status).toBe(202);
      const { approval_id } = (await asked.json()) as { approval_id: string };
      expect((await access.approvals.approve(actor(decider), approval_id, null)).ok).toBe(true);

      const listed = await call(other, 'GET', '/admin-devices?status=active');
      expect(listed.status).toBe(200);
      const page = (await listed.json()) as { items: { id: string; platform: string }[] };
      expect(page.items).toHaveLength(1);
      const id = page.items[0]?.id ?? '';
      expect(page.items[0]?.platform).toBe('ios');

      const forbidden = await call(other, 'GET', `/admin-devices?admin_id=${owner.adminId}`);
      expect(forbidden.status).toBe(403);
      const bad = await call(other, 'POST', '/admin-devices', { label: 'x' });
      expect(bad.status).toBe(422);

      const revoked = await call(other, 'POST', `/admin-devices/${id}/revoke`, { reason: REASON });
      expect(revoked.status).toBe(200);
      expect(((await revoked.json()) as { status: string }).status).toBe('revoked');
      const again = await call(other, 'POST', `/admin-devices/${id}/revoke`, { reason: REASON });
      expect(again.status).toBe(409);
    });
  });
});

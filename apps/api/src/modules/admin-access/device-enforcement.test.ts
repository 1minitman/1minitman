import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminTrustedDevices,
  adminUserRoles,
  adminUsers,
  remoteConfig,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import type { RaisedAlert } from './application/security-alerts';
import { createAdminAccess, type AdminAccess } from './index';
import {
  deviceRequiredSql,
  DEVICE_SETUP_ROUTES,
  ENFORCEMENT_KEY,
  reachesDeviceSetup,
  REQUIRED_ROLES_KEY,
} from './infrastructure/device-enforcement';
import { sessionCookie } from './infrastructure/session-cookie';

// Trusted-device enforcement (MOD-01-API-followup-trusted-device-enforcement, P-0330;
// GAP-MOD01-34 decided 11 Dec 2026, GAP-MOD01-59; TRX-186): off by default; while on, a holder of
// a listed role not signed in with an approved device's passkey reaches only device registration
// (403 `device_required`); the break-glass account is exempt; an approved device raises
// `new_trusted_device`.

const url = process.env.ADMIN_DATABASE_URL;
const BASE = '/admin/v1';

describe('the device setup routes', () => {
  test('reach registration, step-up, /me, keep-alive, sign-out and cancelling a request', () => {
    for (const [method, path] of [
      ['GET', `${BASE}/me`],
      ['POST', `${BASE}/auth/keep-alive`],
      ['POST', `${BASE}/auth/sign-out`],
      ['POST', `${BASE}/auth/step-up/webauthn/options`],
      ['POST', `${BASE}/auth/step-up`],
      ['POST', `${BASE}/me/mfa/webauthn/register/options`],
      ['POST', `${BASE}/me/mfa/webauthn/register/verify`],
      ['GET', `${BASE}/admin-devices`],
      ['POST', `${BASE}/admin-devices`],
      ['POST', `${BASE}/approvals/0193b0a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b/cancel`],
    ] as const) {
      expect(reachesDeviceSetup({ method, path })).toBe(true);
    }
    expect(DEVICE_SETUP_ROUTES).toHaveLength(10);
  });

  test('reach nothing else: other methods, revocation, approving, a TOTP factor', () => {
    for (const [method, path] of [
      ['POST', `${BASE}/me`],
      ['GET', `${BASE}/approvals`],
      ['POST', `${BASE}/approvals/0193b0a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b/approve`],
      ['POST', `${BASE}/approvals/x/cancel/more`],
      ['POST', `${BASE}/admin-devices/0193b0a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b/revoke`],
      ['POST', `${BASE}/me/mfa/totp/start`],
      ['GET', `${BASE}/audit`],
      ['GET', `/v1/me`],
    ] as const) {
      expect(reachesDeviceSetup({ method, path })).toBe(false);
    }
  });
});

describe.skipIf(!url)('trusted-device enforcement on PostgreSQL (GAP-MOD01-59)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const raised: RaisedAlert[] = [];
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  let listedKey = '';
  let savedRoles: unknown;
  let savedEnforcement: unknown;

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }

  const role = async (key: string, permissions: string[]) => {
    const [row] = await withAdminTx(database, async (tx) => {
      const made = await tx
        .insert(adminRoles)
        .values({
          key: `t_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'A role made by the device enforcement test',
        })
        .returning({ id: adminRoles.id, key: adminRoles.key });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: made[0]?.id ?? '', permissionKey });
      }
      return made;
    });
    roleIds.push(row?.id ?? '');
    return { id: row?.id ?? '', key: row?.key ?? '' };
  };

  const makeAdmin = async (label: string, roles: string[] = []) => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Enforcement Admin',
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
    return adminId;
  };

  /** A session of the admin signed in with this factor (their TOTP factor when none is given). */
  const signIn = async (adminId: string, factorId?: string): Promise<Who> => {
    const factor =
      factorId ??
      (
        await database.db
          .select({ id: adminMfaFactors.id })
          .from(adminMfaFactors)
          .where(and(eq(adminMfaFactors.adminId, adminId), eq(adminMfaFactors.kind, 'totp')))
      )[0]?.id ??
      '';
    const issued = await access.sessions.issue({ adminId, mfaFactorId: factor, idleMinutes: 30 });
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  const passkey = async (adminId: string) => {
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminMfaFactors)
        .values({
          adminId,
          kind: 'webauthn',
          label: 'test passkey',
          webauthnCredentialId: new Uint8Array(randomBytes(16)),
          webauthnPublicKey: new Uint8Array(randomBytes(32)),
          webauthnSignCount: 0,
          confirmedAt: new Date(),
        })
        .returning({ id: adminMfaFactors.id }),
    );
    return row?.id ?? '';
  };

  const setConfig = (key: string, value: unknown) =>
    withAdminTx(database, (tx) =>
      tx.update(remoteConfig).set({ value }).where(eq(remoteConfig.key, key)),
    );

  const configOf = async (key: string) =>
    (
      await database.db
        .select({ value: remoteConfig.value, valueType: remoteConfig.valueType })
        .from(remoteConfig)
        .where(eq(remoteConfig.key, key))
    )[0];

  const statusFor = (who: Who, method: string, path: string) =>
    access.ports.status({
      principal: { adminId: who.adminId, sessionId: who.sessionId },
      permission: '',
      scoped: false,
      request: { method, path, headers: new Headers(), ip: '203.0.113.41' },
    });

  const get = (who: Who, path: string) =>
    app.request(`${BASE}${path}`, { headers: { cookie: who.cookie } });

  const required = async (who: Who) =>
    (
      await database.db.execute<{ required: boolean }>(
        sql`SELECT ${deviceRequiredSql(who.adminId, who.sessionId)} AS required`,
      )
    )[0]?.required;

  /** Registers this passkey as a device of `who` and has `decider` approve it. */
  const approvedDevice = async (who: Who, decider: Who, factorId: string) => {
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, who.sessionId)),
    );
    const asked = await access.adminDevices.register(
      {
        caller: { ip: '203.0.113.41', userAgent: 'device-enforcement-test' },
        adminId: who.adminId,
        sessionId: who.sessionId,
      },
      { mfa_factor_id: factorId, label: 'Work laptop', platform: 'macos', reason: 'a test device' },
    );
    if (!asked.ok) throw new Error(`register refused: ${asked.code}`);
    const decided = await access.approvals.approve(
      {
        caller: { ip: '203.0.113.42', userAgent: 'device-enforcement-test' },
        adminId: decider.adminId,
        sessionId: decider.sessionId,
      },
      asked.approvalId,
      null,
    );
    if (!decided.ok) throw new Error(`approve refused: ${decided.code}`);
    return asked.deviceId;
  };

  let holder: Who;
  let unlisted: Who;
  let decider: Who;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({
      appEnv: 'local',
      database,
      alertRaised: async (alert) => {
        raised.push(alert);
      },
    });
    const listed = await role('listed', ['approvals.read']);
    const plain = await role('plain', ['approvals.read']);
    const decides = await role('decides', ['approvals.decide', 'admins.manage', 'approvals.read']);
    listedKey = listed.key;
    holder = await signIn(await makeAdmin('holder', [listed.id]));
    unlisted = await signIn(await makeAdmin('unlisted', [plain.id]));
    decider = await signIn(await makeAdmin('decider', [decides.id]));
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, decider.sessionId)),
    );
    savedRoles = (await configOf(REQUIRED_ROLES_KEY))?.value;
    savedEnforcement = (await configOf(ENFORCEMENT_KEY))?.value;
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
    await setConfig(REQUIRED_ROLES_KEY, savedRoles);
    await setConfig(ENFORCEMENT_KEY, savedEnforcement);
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

  test('0041: the switch is a bool, off; the role list keeps AD-03', async () => {
    expect(await configOf(ENFORCEMENT_KEY)).toEqual({ value: false, valueType: 'bool' });
    expect(savedRoles).toEqual(['super_admin', 'finance', 'trust_safety_lead', 'privacy_officer']);
  });

  test('off: a listed holder on a TOTP session reaches everything, and /me says so', async () => {
    await setConfig(REQUIRED_ROLES_KEY, [listedKey]);
    await setConfig(ENFORCEMENT_KEY, false);
    expect(await required(holder)).toBe(false);
    expect((await get(holder, '/approvals')).status).toBe(200);
    const me = (await (await get(holder, '/me')).json()) as {
      session: { device_required: boolean };
    };
    expect(me.session.device_required).toBe(false);
  });

  test('on: the holder without a device reaches only device setup (403 device_required)', async () => {
    await setConfig(REQUIRED_ROLES_KEY, [listedKey]);
    await setConfig(ENFORCEMENT_KEY, true);
    expect(await required(holder)).toBe(true);
    const refused = await get(holder, '/approvals');
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { reason: string }).reason).toBe('device_required');
    expect((await get(holder, '/admin-devices')).status).toBe(200);
    const me = (await (await get(holder, '/me')).json()) as {
      session: { device_required: boolean };
    };
    expect(me.session.device_required).toBe(true);
    // An admin without a listed role is not touched.
    expect(await required(unlisted)).toBe(false);
    expect((await get(unlisted, '/approvals')).status).toBe(200);
  });

  test('on: what an earlier restriction allows stays reachable (password change, recovery)', async () => {
    await setConfig(REQUIRED_ROLES_KEY, [listedKey]);
    await setConfig(ENFORCEMENT_KEY, true);
    const changing = await signIn(await makeAdmin('changing', [roleIds[0] ?? '']));
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUsers)
        .set({ passwordChangeRequired: true })
        .where(eq(adminUsers.id, changing.adminId)),
    );
    expect(await statusFor(changing, 'POST', `${BASE}/me/password`)).toEqual({ allow: true });
    expect(await statusFor(changing, 'GET', `${BASE}/approvals`)).toMatchObject({
      code: 'password_change_required',
    });
    // A recovery-code session (no factor) adds a TOTP factor first; nothing else opens.
    const recovering = await signIn(await makeAdmin('recovering', [roleIds[0] ?? '']));
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ mfaFactorId: null })
        .where(eq(adminSessions.id, recovering.sessionId)),
    );
    expect(await statusFor(recovering, 'POST', `${BASE}/me/mfa/totp/start`)).toEqual({
      allow: true,
    });
    expect(await statusFor(recovering, 'GET', `${BASE}/admin-devices`)).toMatchObject({
      code: 'mfa_enrolment_required',
    });
    // Once the factor is there, the TOTP session is still not a device.
    expect(await statusFor(holder, 'POST', `${BASE}/me/mfa/totp/start`)).toMatchObject({
      code: 'device_required',
    });
  });

  test('on: the break-glass account is exempt', async () => {
    await setConfig(REQUIRED_ROLES_KEY, [listedKey]);
    await setConfig(ENFORCEMENT_KEY, true);
    class Rollback extends Error {}
    let exempt: boolean | undefined;
    await withAdminTx(database, async (tx) => {
      // One break-glass account may exist (uq_one_break_glass): the holder becomes it, undone.
      await tx.execute(sql`UPDATE admin_users SET is_break_glass = false WHERE is_break_glass`);
      await tx
        .update(adminUsers)
        .set({ isBreakGlass: true })
        .where(eq(adminUsers.id, holder.adminId));
      exempt = (
        await tx.execute<{ required: boolean }>(
          sql`SELECT ${deviceRequiredSql(holder.adminId, holder.sessionId)} AS required`,
        )
      )[0]?.required;
      throw new Rollback();
    }).catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
    expect(exempt).toBe(false);
    expect(await required(holder)).toBe(true);
  });

  test('on: a revoked or lapsed grant of the role no longer counts; an unreadable list counts every role', async () => {
    await setConfig(REQUIRED_ROLES_KEY, [listedKey]);
    await setConfig(ENFORCEMENT_KEY, true);
    const former = await signIn(await makeAdmin('former', [roleIds[0] ?? '']));
    expect(await required(former)).toBe(true);
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUserRoles)
        .set({ revokedAt: new Date() })
        .where(eq(adminUserRoles.adminId, former.adminId)),
    );
    expect(await required(former)).toBe(false);
    // A list that is not a list fails closed: every role of the admin counts.
    await setConfig(REQUIRED_ROLES_KEY, 'not a list');
    expect(await required(unlisted)).toBe(true);
    await setConfig(REQUIRED_ROLES_KEY, [listedKey]);
    expect(await required(unlisted)).toBe(false);
  });

  test('on: a session signed in with an approved device passes; the approval raises new_trusted_device', async () => {
    await setConfig(REQUIRED_ROLES_KEY, [listedKey]);
    await setConfig(ENFORCEMENT_KEY, true);
    const key = await passkey(holder.adminId);
    // The restricted session files the request itself: registration is within device setup.
    const deviceId = await approvedDevice(holder, decider, key);
    const onDevice = await signIn(holder.adminId, key);
    expect(await required(onDevice)).toBe(false);
    expect((await get(onDevice, '/approvals')).status).toBe(200);
    // The TOTP session is still not on a device.
    expect(await required(holder)).toBe(true);

    const alerts = await database.db.execute<{
      id: string;
      admin_id: string;
      evidence: Record<string, unknown>;
    }>(sql`
      SELECT id::text AS id, admin_id::text AS admin_id, evidence FROM admin_security_alerts
      WHERE rule = 'new_trusted_device' AND admin_id = ${holder.adminId}::uuid`);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.evidence).toEqual({ device_id: deviceId, approved_by: decider.adminId });
    // On the bell of the holder and of the manager who approved it; announced after the commit.
    const bells = await database.db.execute<{ admin_id: string }>(sql`
      SELECT admin_id::text AS admin_id FROM admin_notifications
      WHERE type = 'security.alert' AND dedupe_key = ${alerts[0]?.id ?? ''}`);
    expect(bells.map((row) => row.admin_id)).toEqual(
      expect.arrayContaining([holder.adminId, decider.adminId]),
    );
    const told = raised.find((alert) => alert.id === alerts[0]?.id);
    expect(told).toMatchObject({ rule: 'new_trusted_device', adminId: holder.adminId });
    // Audited in the approval's transaction; no field key here, so no e-mail.
    const [audit] = await database.db.execute<{ after: Record<string, unknown> }>(sql`
      SELECT after FROM admin_audit_log
      WHERE action = 'security.alert.create' AND target_id = ${alerts[0]?.id ?? ''}`);
    expect(audit?.after).toMatchObject({ rule: 'new_trusted_device', emailed: false });

    // Revoking the device restricts its session again on the next request.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminTrustedDevices)
        .set({ revokedAt: new Date() })
        .where(eq(adminTrustedDevices.id, deviceId)),
    );
    expect(await required(onDevice)).toBe(true);
  });

  /** A device row written directly, for states the flows reach (or should never reach). */
  const deviceRow = async (
    adminId: string,
    factorId: string,
    state: { approvedBy?: string; rejected?: true },
  ) => {
    await withAdminTx(database, (tx) =>
      tx.insert(adminTrustedDevices).values({
        adminId,
        label: 'Test device',
        platform: 'linux',
        mfaFactorId: factorId,
        ...(state.approvedBy ? { approvedBy: state.approvedBy } : {}),
        ...(state.rejected ? { rejectedAt: new Date(), rejectReason: 'test' } : {}),
      }),
    );
  };

  test('on: a pending, a rejected, or an approved device whose passkey is revoked does not pass (403)', async () => {
    await setConfig(REQUIRED_ROLES_KEY, [listedKey]);
    await setConfig(ENFORCEMENT_KEY, true);
    const listedRole = roleIds[0] ?? '';
    // Pending: filed through the flow, not yet approved.
    const pendingAdmin = await makeAdmin('pending', [listedRole]);
    const pendingKey = await passkey(pendingAdmin);
    const filer = await signIn(pendingAdmin);
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, filer.sessionId)),
    );
    const asked = await access.adminDevices.register(
      {
        caller: { ip: '203.0.113.43', userAgent: 'device-enforcement-test' },
        adminId: pendingAdmin,
        sessionId: filer.sessionId,
      },
      {
        mfa_factor_id: pendingKey,
        label: 'New laptop',
        platform: 'linux',
        reason: 'a test device',
      },
    );
    expect(asked.ok).toBe(true);
    const onPending = await signIn(pendingAdmin, pendingKey);
    expect(await required(onPending)).toBe(true);
    expect(((await (await get(onPending, '/approvals')).json()) as { reason: string }).reason).toBe(
      'device_required',
    );
    // Rejected: closed rows have no approver, but the check also refuses one that has both.
    const rejectedAdmin = await makeAdmin('rejected', [listedRole]);
    const rejectedKey = await passkey(rejectedAdmin);
    await deviceRow(rejectedAdmin, rejectedKey, { approvedBy: decider.adminId, rejected: true });
    const onRejected = await signIn(rejectedAdmin, rejectedKey);
    expect(await required(onRejected)).toBe(true);
    expect((await get(onRejected, '/approvals')).status).toBe(403);
    // Approved, but its passkey has since been revoked.
    const revokedAdmin = await makeAdmin('keyrevoked', [listedRole]);
    const revokedKey = await passkey(revokedAdmin);
    await deviceRow(revokedAdmin, revokedKey, { approvedBy: decider.adminId });
    const onRevokedKey = await signIn(revokedAdmin, revokedKey);
    expect(await required(onRevokedKey)).toBe(false);
    await withAdminTx(database, (tx) =>
      tx
        .update(adminMfaFactors)
        .set({ revokedAt: new Date() })
        .where(eq(adminMfaFactors.id, revokedKey)),
    );
    expect(await required(onRevokedKey)).toBe(true);
    expect((await get(onRevokedKey, '/approvals')).status).toBe(403);
  });

  test('on: a holder whose only listed grant has expired, or whose listed role is archived, reaches everything', async () => {
    await setConfig(ENFORCEMENT_KEY, true);
    const expiring = await role('expiring', ['approvals.read']);
    const archived = await role('archived', ['approvals.read']);
    await setConfig(REQUIRED_ROLES_KEY, [listedKey, expiring.key, archived.key]);
    // Expired: granted two days ago, ended yesterday.
    const lapsedAdmin = await makeAdmin('lapsed');
    await withAdminTx(database, (tx) =>
      tx.insert(adminUserRoles).values({
        adminId: lapsedAdmin,
        roleId: expiring.id,
        grantedAt: new Date(Date.now() - 2 * 86_400_000),
        expiresAt: new Date(Date.now() - 86_400_000),
      }),
    );
    const lapsed = await signIn(lapsedAdmin);
    expect(await required(lapsed)).toBe(false);
    // The same grant, live: the holder is restricted, so the expiry is what lets them through.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUserRoles)
        .set({ expiresAt: new Date(Date.now() + 86_400_000) })
        .where(eq(adminUserRoles.adminId, lapsedAdmin)),
    );
    expect(await required(lapsed)).toBe(true);
    // Archived role: no longer held (as `v_admin_effective_permissions` reads it).
    const archivedAdmin = await makeAdmin('archived', [archived.id]);
    const onArchived = await signIn(archivedAdmin);
    expect(await required(onArchived)).toBe(true);
    await withAdminTx(database, (tx) =>
      tx.update(adminRoles).set({ archivedAt: new Date() }).where(eq(adminRoles.id, archived.id)),
    );
    expect(await required(onArchived)).toBe(false);
    expect((await get(onArchived, '/approvals')).status).not.toBe(403);
  });
});

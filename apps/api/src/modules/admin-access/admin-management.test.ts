import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database, type Tx } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { plainValues, renderCopy } from '@1minitman/messaging';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { testAppDeps } from '../../platform/observability/test-support';
import { createQueueReassigners, QueueReassignerError } from './application/queue-reassigner';
import { createAdminAccess, type AdminAccess } from './index';
import {
  INVITE_RECIPIENT_COLUMN,
  INVITE_TOKEN_COLUMN,
  isActiveSuperAdmin,
  normaliseEmail,
} from './infrastructure/admin-management-executors';
import { maskFields } from './infrastructure/approval-engine';
import { sessionCookie } from './infrastructure/session-cookie';

// MOD-01-API-08: admin user management (rules 41–45 and 48; [ADM A08]; TRX-120) through the
// approval engine, the engine's `mayDecide` and `maskFor` hooks, the QueueReassigner port, and
// the inviter on GET /me (GAP-MOD01-22 (a)). Writes to shared tables that must not persist run in
// a transaction that is rolled back.

const url = process.env.ADMIN_DATABASE_URL;

class Rollback extends Error {}

describe('the QueueReassigner registry', () => {
  test('one reassigner per kind, called in kind order with the counts', async () => {
    const reassigners = createQueueReassigners();
    const calls: string[] = [];
    reassigners.register({
      kind: 'support_ticket',
      reassign: (_tx, input) => {
        calls.push(`support_ticket:${input.adminId}:${input.reassignTo}`);
        return Promise.resolve(2);
      },
    });
    reassigners.register({
      kind: 'moderation_case',
      reassign: () => {
        calls.push('moderation_case');
        return Promise.resolve(0);
      },
    });
    expect(() =>
      reassigners.register({ kind: 'support_ticket', reassign: () => Promise.resolve(0) }),
    ).toThrow(QueueReassignerError);
    expect(reassigners.kinds()).toEqual(['moderation_case', 'support_ticket']);
    const moved = await reassigners.reassignAll({} as Tx, {
      adminId: 'a',
      reassignTo: null,
      approvalId: 'p',
    });
    expect(moved).toEqual([
      { kind: 'moderation_case', count: 0 },
      { kind: 'support_ticket', count: 2 },
    ]);
    expect(calls).toEqual(['moderation_case', 'support_ticket:a:null']);
  });
});

describe('pure helpers', () => {
  test('normaliseEmail trims, lowers and refuses what is not an address', () => {
    expect(normaliseEmail('  New.Admin@1MINIT.com ')).toBe('new.admin@1minit.com');
    expect(normaliseEmail('no-at-sign')).toBeNull();
    expect(normaliseEmail('a@b')).toBeNull();
    expect(normaliseEmail(42)).toBeNull();
    expect(normaliseEmail(`${'a'.repeat(250)}@x.com`)).toBeNull();
  });

  test('maskFields masks only the named fields that hold a value', () => {
    expect(
      maskFields({ email: 'x@y.com', full_name: 'A B', none: null }, ['email', 'none']),
    ).toEqual({ email: '[masked]', full_name: 'A B', none: null });
  });
});

describe.skipIf(!url)('admin user management on PostgreSQL (rules 41–45)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const ended: string[] = [];
  const reassigned: { adminId: string; reassignTo: string | null }[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }

  const email = (label: string) => `${label}.${run}@1minit.com`;

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `m_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'A role made by the admin management test',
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

  const systemRole = async (key: string) =>
    (
      await database.db
        .select({ id: adminRoles.id })
        .from(adminRoles)
        .where(eq(adminRoles.key, key))
    )[0]?.id ?? '';

  const makeAdmin = async (
    label: string,
    roles: string[] = [],
    status: 'active' | 'suspended' | 'deactivated' = 'active',
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: email(label),
          fullName: 'Synthetic Managed Admin',
          displayName: `${label} ${letters}`.slice(0, 40),
          status,
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
          ...(status === 'deactivated' ? { deactivatedAt: new Date() } : {}),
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
    caller: { ip: '203.0.113.12', userAgent: 'admin-management-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  let manager: Who;
  let decider: Who;
  let superAdmin: Who;
  let superDecider: Who;
  let reader: Who;
  let viewerRole = '';
  let superRole = '';

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({
      appEnv: 'local',
      database,
      fieldCipher: cipher,
      sessionsEnded: (adminId) => {
        ended.push(adminId);
        return Promise.resolve();
      },
    });
    access.queueReassigners.register({
      kind: 'test_queue',
      reassign: (_tx, input) => {
        reassigned.push({ adminId: input.adminId, reassignTo: input.reassignTo });
        return Promise.resolve(3);
      },
    });
    superRole = await systemRole('super_admin');
    const manages = await role('manages', ['admins.manage', 'admins.read', 'approvals.read']);
    const decides = await role('decides', [
      'approvals.decide',
      'admins.manage',
      'admins.read',
      'admins.unlock',
    ]);
    viewerRole = await role('views', ['admins.read', 'approvals.read']);
    manager = await makeAdmin('manager', [manages]);
    decider = await makeAdmin('decider', [decides]);
    superAdmin = await makeAdmin('super', [manages, superRole]);
    superDecider = await makeAdmin('superdecider', [decides, superRole]);
    reader = await makeAdmin('reader', [viewerRole]);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: {
          readMe: access.readMe,
          approvals: access.approvals,
          rbac: access.rbac,
          adminDirectory: access.adminDirectory,
        },
      },
    });
  });

  afterAll(async () => {
    // Test roles and grants go; admins stay with their sessions ended (approvals and audit rows
    // point at them), and so do their outbox rows' admins. Invited admins are found by address.
    await withAdminTx(database, async (tx) => {
      const made = await tx
        .select({ id: adminUsers.id })
        .from(adminUsers)
        .where(sql`${adminUsers.email} LIKE ${`%.${run}@1minit.com`}`);
      const ids = [...new Set([...admins, ...made.map((row) => row.id)])];
      for (const id of ids) {
        await tx.execute(sql`DELETE FROM notifications WHERE recipient_ref_id = ${id}::uuid`);
      }
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, ids));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roleIds));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, ids), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  const REASON = 'a synthetic change for the admin management test';

  const ask = (who: Who, action: string, targetId: string | null, change: object) =>
    access.approvals.request(actor(who), { action, targetId, change, reason: REASON });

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

  /** Every action written under an approval, in chain order. */
  const auditOfApproval = async (approvalId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE approval_id = ${approvalId}::uuid
        ORDER BY chain_seq`)
    ).map((row) => row.action);

  /**
   * Asks as `asker` and approves as `approver`, asserting the audit exactly (MOD-01 API gate
   * item 3): the request writes only `<action>.request`; the approval writes `approval.approve`,
   * `<action>`, `approval.execute` and, for some actions, more rows before the change (`extra`,
   * in chain order; `ownExtra` is the part of it that carries this approval's id).
   */
  const throughExactly = async (
    action: string,
    targetId: string | null,
    change: object,
    asker: Who = manager,
    approver: Who = decider,
    extra: string[] = [],
    ownExtra: string[] = [],
  ) => {
    const beforeRequest = await chainNow();
    const asked = await ask(asker, action, targetId, change);
    if (!asked.ok) return asked;
    expect(await auditSince(asker.adminId, beforeRequest)).toEqual([`${action}.request`]);
    const beforeApproval = await chainNow();
    const done = await access.approvals.approve(actor(approver), asked.approvalId, null);
    expect(done.ok).toBe(true);
    expect(await auditSince(approver.adminId, beforeApproval)).toEqual([
      'approval.approve',
      ...extra,
      action,
      'approval.execute',
    ]);
    expect(await auditOfApproval(asked.approvalId)).toEqual([
      `${action}.request`,
      'approval.approve',
      ...ownExtra,
      action,
      'approval.execute',
    ]);
    return done;
  };

  const adminRow = async (adminId: string) =>
    (
      await database.db.execute<{
        status: string;
        full_name: string;
        display_name: string;
        invited_by: string | null;
        invite_token_hash: Uint8Array | null;
        invite_expires_at: Date | null;
        password_hash: string | null;
        password_change_required: boolean;
        deactivated_at: Date | null;
        locked_until: Date | null;
        failed_logins: number;
      }>(sql`
        SELECT status::text AS status, full_name, display_name, invited_by::text AS invited_by,
               invite_token_hash, invite_expires_at, password_hash, password_change_required,
               deactivated_at, locked_until, failed_logins
        FROM admin_users WHERE id = ${adminId}::uuid`)
    )[0];

  const liveSessions = async (adminId: string) =>
    database.db.execute<{ revoke_reason: string | null; revoked_at: Date | null }>(sql`
      SELECT revoke_reason, revoked_at FROM admin_sessions WHERE admin_id = ${adminId}::uuid`);

  const auditActions = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log
        WHERE target_type = 'admin_user' AND target_id = ${targetId}
        ORDER BY created_at, id`)
    ).map((row) => row.action);

  const outbox = async (adminId: string) =>
    database.db.execute<{
      template_code: string;
      recipient_kind: string;
      channel: string;
      params: Record<string, unknown>;
      recipient_enc: Uint8Array;
      recipient_hash: Uint8Array;
    }>(sql`
      SELECT template_code, recipient_kind, channel::text AS channel, params, recipient_enc,
             recipient_hash
      FROM notifications WHERE recipient_ref_id = ${adminId}::uuid ORDER BY created_at, id`);

  const displayNameOf = async (adminId: string) => {
    const [row] = await database.db
      .select({ name: adminUsers.displayName })
      .from(adminUsers)
      .where(eq(adminUsers.id, adminId));
    return row?.name;
  };

  const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  const hex = (bytes: Uint8Array | null | undefined) =>
    bytes ? Buffer.from(bytes).toString('hex') : null;

  test('every A08 action has its executor', () => {
    expect(access.approvalRegistry.actions()).toEqual(
      expect.arrayContaining([
        'admin.deactivate',
        'admin.invite',
        'admin.invite.resend',
        'admin.mfa.reset',
        'admin.reactivate',
        'admin.suspend',
        'admin.unlock',
        'admin.update',
      ]),
    );
  });

  describe('invite (rules 45 and 48)', () => {
    const invite = (
      label: string,
      roles: object[] = [
        { role_id: viewerRole, scope_kind: 'global', scope_value: null, expires_at: null },
      ],
    ) => ({
      email: email(label),
      full_name: 'Invited Test Admin',
      display_name: `Inv ${letters}`,
      roles,
    });

    test(
      'an approved invite makes an invited admin with its grants and a sealed N37 row',
      () =>
        // The N37 row is due at once, and the worker's delivery tests take any due row and strip its
        // sealed token: they hold the shared lock per test, so this test reads its row under it.
        withSharedTablesLock(async () => {
          const done = await throughExactly('admin.invite', null, invite('invitee'));
          expect(done.ok).toBe(true);
          const [made] = await database.db
            .select({ id: adminUsers.id })
            .from(adminUsers)
            .where(eq(adminUsers.email, email('invitee')));
          const adminId = made?.id ?? '';
          const row = await adminRow(adminId);
          expect(row?.status).toBe('invited');
          expect(row?.invited_by).toBe(manager.adminId);
          expect(row?.invite_token_hash).not.toBeNull();
          const hours = (new Date(row!.invite_expires_at!).getTime() - Date.now()) / 3_600_000;
          expect(hours).toBeGreaterThan(70);
          expect(hours).toBeLessThanOrEqual(72);
          const grants = await database.db
            .select({ roleId: adminUserRoles.roleId, grantedBy: adminUserRoles.grantedBy })
            .from(adminUserRoles)
            .where(eq(adminUserRoles.adminId, adminId));
          expect(grants).toEqual([{ roleId: viewerRole, grantedBy: manager.adminId }]);

          const [mail, ...more] = await outbox(adminId);
          expect(more).toEqual([]);
          expect(mail?.template_code).toBe('N37');
          expect(mail?.recipient_kind).toBe('admin');
          expect(mail?.channel).toBe('email');
          // No role details, no plain token (rules 45 and 48); the copy's other arguments (TRX-176,
          // P-0307): the inviter's display name and admin.invite_valid_hours.
          expect(Object.keys(mail?.params ?? {}).sort()).toEqual([
            'hours',
            'invite_expires_at',
            'name',
            'token_enc',
          ]);
          const inviter = (await displayNameOf(manager.adminId)) ?? 'no inviter';
          expect(mail?.params.name).toBe(inviter);
          expect(mail?.params.hours).toBe(String(Math.round(hours)));
          const token = new TextDecoder().decode(
            await cipher.decrypt(
              INVITE_TOKEN_COLUMN,
              adminId,
              new Uint8Array(Buffer.from(String(mail?.params.token_enc), 'base64')),
            ),
          );
          expect(sha256(token)).toBe(hex(row?.invite_token_hash) ?? '');
          // The published copy renders with what the row carries, the link as delivery builds it.
          const [copy] = await database.db.execute<{ value: string; is_icu: boolean }>(sql`
        SELECT value, is_icu FROM i18n_strings
        WHERE key = 'n37.body' AND locale = 'en' AND status = 'published'`);
          const rendered = renderCopy(
            { value: copy?.value ?? '', isIcu: copy?.is_icu ?? false },
            { ...plainValues(mail?.params ?? {}), link: `https://console.test/invite/${token}` },
          );
          expect(rendered.ok).toBe(true);
          expect(rendered.ok && rendered.text).toContain(inviter);
          const address = new TextDecoder().decode(
            await cipher.decrypt(
              INVITE_RECIPIENT_COLUMN,
              adminId,
              new Uint8Array(mail!.recipient_enc),
            ),
          );
          expect(address).toBe(email('invitee'));
          expect(hex(mail?.recipient_hash)).toBe(sha256(email('invitee')));
          const [verb] = await database.db.execute<{
            action: string;
            target_id: string | null;
          }>(sql`
        SELECT action, target_id FROM admin_audit_log
        WHERE action = 'admin.invite' AND approval_id = ${done.ok ? done.approval.id : ''}::uuid`);
          expect(verb?.action).toBe('admin.invite');
          // The request and its audit row name the admin it made (GAP-MOD01-56).
          expect(verb?.target_id).toBe(adminId);
          expect(done.ok && done.approval.targetId).toBe(adminId);
          const [stored] = await database.db.execute<{ target_id: string | null }>(sql`
        SELECT target_id FROM admin_approvals WHERE id = ${done.ok ? done.approval.id : ''}::uuid`);
          expect(stored?.target_id).toBe(adminId);
        }, url),
      120_000,
    );

    test('an address off the staff domains is refused, and so is one in use', async () => {
      const off = await ask(manager, 'admin.invite', null, {
        ...invite('offdomain'),
        email: `offdomain.${run}@example.com`,
      });
      expect(off).toMatchObject({ ok: false, code: 'validation' });
      const taken = await ask(manager, 'admin.invite', null, {
        ...invite('x'),
        email: email('manager'),
      });
      expect(taken).toMatchObject({ ok: false, code: 'duplicate' });
    });

    test('a malformed invite and a role rule are refused', async () => {
      const none = await ask(manager, 'admin.invite', null, { ...invite('noroles'), roles: [] });
      expect(none).toMatchObject({ ok: false, code: 'validation' });
      const twice = await ask(manager, 'admin.invite', null, {
        ...invite('twice'),
        roles: [
          { role_id: viewerRole, scope_kind: 'global', scope_value: null, expires_at: null },
          { role_id: viewerRole, scope_kind: 'global', scope_value: null, expires_at: null },
        ],
      });
      expect(twice).toMatchObject({ ok: false, code: 'validation' });
      const own = await ask(manager, 'admin.invite', null, {
        ...invite('own'),
        roles: [{ role_id: viewerRole, scope_kind: 'own', scope_value: null, expires_at: null }],
      });
      expect(own).toMatchObject({ ok: false, code: 'validation' });
      const unknown = await ask(manager, 'admin.invite', null, {
        ...invite('unknown'),
        roles: [
          {
            role_id: crypto.randomUUID(),
            scope_kind: 'global',
            scope_value: null,
            expires_at: null,
          },
        ],
      });
      expect(unknown).toMatchObject({ ok: false, code: 'validation' });
      const past = await ask(manager, 'admin.invite', null, {
        ...invite('past'),
        roles: [
          {
            role_id: viewerRole,
            scope_kind: 'global',
            scope_value: null,
            expires_at: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      });
      expect(past).toMatchObject({ ok: false, code: 'validation' });
    });

    test('the staff domain key decides: missing or empty refuses with 503 (rule 3)', async () => {
      const executor = access.approvalRegistry.get('admin.invite');
      let code: string | undefined;
      await database.db
        .transaction(async (tx) => {
          await tx.execute(sql`
            UPDATE remote_config SET value = '[]'::jsonb WHERE key = 'admin.allowed_email_domains'`);
          code = (await executor?.check?.(tx, null, invite('nokey')))?.code;
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });
      expect(code).toBe('dependency_unavailable');
    });

    test('without the field key the approved invite fails and nothing is made', async () => {
      const bare = createAdminAccess({ appEnv: 'local', database });
      const asked = await bare.approvals.request(actor(manager), {
        action: 'admin.invite',
        targetId: null,
        change: invite('nocipher'),
        reason: REASON,
      });
      expect(asked.ok).toBe(true);
      if (!asked.ok) return;
      const approved = await bare.approvals.approve(actor(decider), asked.approvalId, null);
      expect(approved).toMatchObject({ ok: false, code: 'dependency_unavailable' });
      const rows = await database.db
        .select({ id: adminUsers.id })
        .from(adminUsers)
        .where(eq(adminUsers.email, email('nocipher')));
      expect(rows).toEqual([]);
    });

    test("the invitee's address is masked to readers without admins.manage (TRX-120)", async () => {
      const asked = await ask(manager, 'admin.invite', null, invite('masked'));
      if (!asked.ok) throw new Error('not asked');
      const seen = await access.approvals.get(reader.adminId, asked.approvalId);
      expect('payload' in seen && seen.payload.after.email).toBe('[masked]');
      const own = await access.approvals.get(manager.adminId, asked.approvalId);
      expect('payload' in own && own.payload.after.email).toBe(email('masked'));
      const page = await access.approvals.list(
        reader.adminId,
        { limit: 100, sort: 'requested_at:desc' },
        { tab: 'all' },
      );
      const listed =
        'items' in page ? page.items.find((item) => item.id === asked.approvalId) : null;
      expect(listed?.payload.after.email).toBe('[masked]');
      await access.approvals.cancel(actor(manager), asked.approvalId);
    });

    test('a deactivated admin is re-invited on the same row, asked only by a super admin', async () => {
      const leaver = await makeAdmin('leaver', [], 'deactivated');
      const change = { ...invite('leaver'), email: email('leaver') };
      // Only a super admin asks (the route's check): a manager is refused over HTTP.
      const refused = await app.request('/admin/v1/admins/invite', {
        method: 'POST',
        headers: {
          cookie: manager.cookie,
          'cf-connecting-ip': '203.0.113.12',
          'idempotency-key': crypto.randomUUID(),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          ...change,
          roles: [{ role_id: viewerRole, scope_kind: 'global' }],
          reason: REASON,
        }),
      });
      expect(refused.status).toBe(403);
      // Nobody re-invites themselves.
      expect(await ask(leaver, 'admin.invite', leaver.adminId, change)).toMatchObject({
        ok: false,
        code: 'permission',
      });
      const done = await throughExactly(
        'admin.invite',
        leaver.adminId,
        change,
        superAdmin,
        decider,
      );
      expect(done.ok).toBe(true);
      const row = await adminRow(leaver.adminId);
      expect(row?.status).toBe('invited');
      expect(row?.password_hash).toBeNull();
      expect(row?.deactivated_at).toBeNull();
      expect(row?.invited_by).toBe(superAdmin.adminId);
      expect((await outbox(leaver.adminId)).length).toBe(1);
      // Only a deactivated row is re-invited.
      const again = await ask(superAdmin, 'admin.invite', leaver.adminId, change);
      expect(again).toMatchObject({ ok: false, code: 'illegal_state' });
    });

    test('resend rotates the token of an invited admin only', async () => {
      const [made] = await database.db
        .select({ id: adminUsers.id })
        .from(adminUsers)
        .where(eq(adminUsers.email, email('invitee')));
      const adminId = made?.id ?? '';
      const before = await adminRow(adminId);
      const done = await throughExactly('admin.invite.resend', adminId, {});
      expect(done.ok).toBe(true);
      const after = await adminRow(adminId);
      expect(hex(after?.invite_token_hash)).not.toBe(hex(before?.invite_token_hash));
      const [, again, ...more] = await outbox(adminId);
      expect(more.length).toBe(0);
      expect(again?.params.name).toBe(await displayNameOf(manager.adminId));
      expect(Object.keys(again?.params ?? {}).sort()).toEqual([
        'hours',
        'invite_expires_at',
        'name',
        'token_enc',
      ]);
      const active = await ask(manager, 'admin.invite.resend', decider.adminId, {});
      expect(active).toMatchObject({ ok: false, code: 'illegal_state' });
    });
  });

  describe('lifecycle (rules 41, 42)', () => {
    test('nobody acts on their own account here (rule 42)', async () => {
      for (const action of [
        'admin.update',
        'admin.suspend',
        'admin.deactivate',
        'admin.mfa.reset',
        'admin.invite.resend',
        'admin.reactivate',
        'admin.unlock',
      ]) {
        const change = action === 'admin.update' ? { display_name: 'Self' } : {};
        const asked = await ask(manager, action, manager.adminId, change);
        expect(asked).toMatchObject({ ok: false, code: 'permission' });
      }
    });

    test('names change through approval', async () => {
      const target = await makeAdmin('renamed');
      const done = await throughExactly('admin.update', target.adminId, {
        full_name: 'Renamed Test Admin',
      });
      expect(done.ok).toBe(true);
      expect((await adminRow(target.adminId))?.full_name).toBe('Renamed Test Admin');
      const bad = await ask(manager, 'admin.update', target.adminId, { email: 'x@1minit.com' });
      expect(bad).toMatchObject({ ok: false, code: 'validation' });
    });

    test('suspend ends sessions and tells the tabs; reactivate only from suspended', async () => {
      const target = await makeAdmin('suspended', [viewerRole]);
      const done = await throughExactly('admin.suspend', target.adminId, {});
      expect(done.ok).toBe(true);
      expect((await adminRow(target.adminId))?.status).toBe('suspended');
      expect((await liveSessions(target.adminId)).map((s) => s.revoke_reason)).toEqual([
        'suspended',
      ]);
      expect(ended).toContain(target.adminId);
      // Grants are kept, inert while suspended.
      const kept = await database.db
        .select({ id: adminUserRoles.id })
        .from(adminUserRoles)
        .where(and(eq(adminUserRoles.adminId, target.adminId), isNull(adminUserRoles.revokedAt)));
      expect(kept.length).toBe(1);
      const again = await ask(manager, 'admin.suspend', target.adminId, {});
      expect(again).toMatchObject({ ok: false, code: 'illegal_state' });
      expect((await throughExactly('admin.reactivate', target.adminId, {})).ok).toBe(true);
      expect((await adminRow(target.adminId))?.status).toBe('active');
      const active = await ask(manager, 'admin.reactivate', target.adminId, {});
      expect(active).toMatchObject({ ok: false, code: 'illegal_state' });
    });

    test('the last active super admin is never suspended or deactivated (rule 42)', async () => {
      const suspend = access.approvalRegistry.get('admin.suspend');
      const deactivate = access.approvalRegistry.get('admin.deactivate');
      const outcome: Record<string, unknown> = {};
      await database.db
        .transaction(async (tx) => {
          // Only `superAdmin` is left holding super_admin, in this transaction only.
          await tx.execute(sql`
            UPDATE admin_user_roles SET revoked_at = now()
            WHERE role_id = ${superRole}::uuid AND admin_id <> ${superAdmin.adminId}::uuid
              AND revoked_at IS NULL`);
          outcome.other = await suspend?.check?.(tx, decider.adminId, {});
          // A break-glass grant ends within 4 hours, so it never counts as another super admin.
          await tx.execute(sql`
            INSERT INTO admin_user_roles (admin_id, role_id, is_break_glass, expires_at)
            VALUES (${decider.adminId}::uuid, ${superRole}::uuid, true, now() + interval '1 hour')`);
          outcome.suspend = await suspend?.check?.(tx, superAdmin.adminId, {});
          outcome.deactivate = await deactivate?.check?.(tx, superAdmin.adminId, {
            reassign_to: null,
          });
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });
      const last = { code: 'illegal_state', details: { cause: 'last_super_admin' } };
      expect(outcome.suspend).toMatchObject(last);
      expect(outcome.deactivate).toMatchObject(last);
      expect(outcome.other).toBeNull();
    });

    test('deactivate revokes everything, moves the work and cancels their requests (rule 41)', async () => {
      const leaver = await makeAdmin('deactivated', [viewerRole]);
      const taker = await makeAdmin('taker');
      await withAdminTx(database, async (tx) => {
        const [factor] = await tx
          .select({ id: adminMfaFactors.id })
          .from(adminMfaFactors)
          .where(eq(adminMfaFactors.adminId, leaver.adminId));
        await tx.execute(sql`
          INSERT INTO admin_recovery_codes (admin_id, code_hash, batch_id)
          VALUES (${leaver.adminId}::uuid, sha256(convert_to(${run}, 'UTF8')), uuid_v7())`);
        await tx.execute(sql`
          INSERT INTO admin_trusted_devices (admin_id, label, platform, mfa_factor_id)
          VALUES (${leaver.adminId}::uuid, 'test device', 'macos', ${factor?.id}::uuid)`);
      });
      // A pending request of the leaver, and a failed one (which cannot be cancelled).
      const pending = await ask(leaver, 'admin.update', decider.adminId, { display_name: 'Pend' });
      expect(pending.ok).toBe(true);
      const failedId = await withAdminTx(database, async (tx) => {
        const [row] = await tx.execute<{ id: string }>(sql`
          INSERT INTO admin_approvals (permission_key, action, target_type, target_id, payload,
                                       reason, requested_by, status, decided_by, decided_at,
                                       execution_error)
          VALUES ('admins.manage', 'admin.update', 'admin_user', ${decider.adminId},
                  ${JSON.stringify({ before: { display_name: `decider ${letters}`.slice(0, 40) }, after: { display_name: 'Fail' } })}::jsonb,
                  ${REASON}, ${leaver.adminId}::uuid, 'failed', ${manager.adminId}::uuid, now(),
                  'dependency_unavailable')
          RETURNING id::text AS id`);
        return row?.id ?? '';
      });
      // Someone else's request naming the leaver as its only approver.
      const namedId = await withAdminTx(database, async (tx) => {
        const [row] = await tx.execute<{ id: string }>(sql`
          INSERT INTO admin_approvals (permission_key, action, target_type, target_id, payload,
                                       reason, requested_by, approver_id)
          VALUES ('admins.manage', 'admin.update', 'admin_user', ${taker.adminId},
                  ${JSON.stringify({ before: { display_name: 'Taker' }, after: { display_name: 'Named' } })}::jsonb,
                  ${REASON}, ${manager.adminId}::uuid, ${leaver.adminId}::uuid)
          RETURNING id::text AS id`);
        return row?.id ?? '';
      });

      const bad = await ask(manager, 'admin.deactivate', leaver.adminId, {
        reassign_to: leaver.adminId,
      });
      expect(bad).toMatchObject({ ok: false, code: 'validation' });
      const done = await throughExactly(
        'admin.deactivate',
        leaver.adminId,
        { reassign_to: taker.adminId },
        manager,
        decider,
        // One moved queue kind, the leaver's pending request cancelled, the request that
        // named them as approver released.
        ['admin.queue.reassign', 'approval.cancel', 'approval.reassign'],
        ['admin.queue.reassign'],
      );
      expect(done.ok).toBe(true);
      const row = await adminRow(leaver.adminId);
      expect(row?.status).toBe('deactivated');
      expect(row?.deactivated_at).not.toBeNull();
      expect((await liveSessions(leaver.adminId)).map((s) => s.revoke_reason)).toEqual([
        'deactivated',
      ]);
      const [left] = await database.db.execute<{
        grants: number;
        factors: number;
        codes: number;
        devices: number;
      }>(sql`
        SELECT
          (SELECT count(*)::int FROM admin_user_roles WHERE admin_id = ${leaver.adminId}::uuid AND revoked_at IS NULL) AS grants,
          (SELECT count(*)::int FROM admin_mfa_factors WHERE admin_id = ${leaver.adminId}::uuid AND revoked_at IS NULL) AS factors,
          (SELECT count(*)::int FROM admin_recovery_codes WHERE admin_id = ${leaver.adminId}::uuid AND revoked_at IS NULL) AS codes,
          (SELECT count(*)::int FROM admin_trusted_devices WHERE admin_id = ${leaver.adminId}::uuid AND revoked_at IS NULL) AS devices`);
      expect(left).toEqual({ grants: 0, factors: 0, codes: 0, devices: 0 });
      expect(reassigned).toContainEqual({ adminId: leaver.adminId, reassignTo: taker.adminId });
      expect(await auditActions(leaver.adminId)).toEqual(
        expect.arrayContaining([
          'admin.deactivate.request',
          'admin.queue.reassign',
          'admin.deactivate',
        ]),
      );
      expect(ended).toContain(leaver.adminId);
      const [cancelled] = await database.db.execute<{ status: string; decision_note: string }>(sql`
        SELECT status::text AS status, decision_note FROM admin_approvals
        WHERE id = ${pending.ok ? pending.approvalId : ''}::uuid`);
      expect(cancelled).toEqual({ status: 'cancelled', decision_note: 'requester_deactivated' });
      // The request that named the leaver is open to any eligible approver again, and audited.
      const [named] = await database.db.execute<{ status: string; approver_id: string | null }>(sql`
        SELECT status::text AS status, approver_id::text AS approver_id FROM admin_approvals
        WHERE id = ${namedId}::uuid`);
      expect(named).toEqual({ status: 'pending', approver_id: null });
      const [released] = await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log
        WHERE target_type = 'admin_approval' AND target_id = ${namedId} AND action = 'approval.reassign'`);
      expect(released?.action).toBe('approval.reassign');
      // The failed request of the leaver can no longer be retried.
      const retry = await access.approvals.approve(actor(superDecider), failedId, null);
      expect(retry).toMatchObject({ ok: false, code: 'illegal_state' });
      // Final: no second deactivation, no reactivation.
      expect(await ask(manager, 'admin.deactivate', leaver.adminId, {})).toMatchObject({
        ok: false,
        code: 'illegal_state',
      });
      expect(await ask(manager, 'admin.reactivate', leaver.adminId, {})).toMatchObject({
        ok: false,
        code: 'illegal_state',
      });
      expect(
        await ask(manager, 'admin.update', leaver.adminId, { full_name: 'Gone Admin' }),
      ).toMatchObject({
        ok: false,
        code: 'illegal_state',
      });
    });
  });

  describe('MFA reset (rule 43)', () => {
    test('only a super admin other than the requester decides it', async () => {
      const target = await makeAdmin('mfareset');
      const beforeRequest = await chainNow();
      const asked = await ask(superAdmin, 'admin.mfa.reset', target.adminId, {});
      if (!asked.ok) throw new Error('not asked');
      // MOD-01 API gate item 3: the request writes exactly its `.request` row.
      expect(await auditSince(superAdmin.adminId, beforeRequest)).toEqual([
        'admin.mfa.reset.request',
      ]);
      // A decider without super_admin: refused, and the request is not waiting for them.
      expect(await access.approvals.approve(actor(decider), asked.approvalId, null)).toMatchObject({
        ok: false,
        code: 'permission',
      });
      const waiting = await access.approvals.list(
        decider.adminId,
        { limit: 100, sort: 'requested_at:desc' },
        { tab: 'waiting' },
      );
      expect('items' in waiting && waiting.items.some((i) => i.id === asked.approvalId)).toBe(
        false,
      );
      // The waiting count leaves it out the same way (GAP-MOD01-48).
      if (!('items' in waiting) || waiting.has_more) throw new Error('one page expected');
      expect(await access.approvals.count(decider.adminId, 'waiting')).toBe(waiting.items.length);
      expect(await access.approvals.count(superDecider.adminId, 'waiting')).toBeGreaterThan(0);
      const waitingSuper = await access.approvals.list(
        superDecider.adminId,
        { limit: 100, sort: 'requested_at:desc' },
        { tab: 'waiting' },
      );
      expect(
        'items' in waitingSuper && waitingSuper.items.some((i) => i.id === asked.approvalId),
      ).toBe(true);
      // The requester, a super admin too, cannot approve their own request.
      expect(
        await access.approvals.approve(actor(superAdmin), asked.approvalId, null),
      ).toMatchObject({
        ok: false,
        code: 'approval_self',
      });
      // Naming a non-super-admin approver is a field error.
      const named = await access.approvals.request(actor(superAdmin), {
        action: 'admin.mfa.reset',
        targetId: target.adminId,
        change: {},
        reason: REASON,
        approverId: decider.adminId,
      });
      expect(named).toMatchObject({ ok: false, code: 'validation' });

      const beforeApproval = await chainNow();
      const done = await access.approvals.approve(actor(superDecider), asked.approvalId, null);
      expect(done.ok).toBe(true);
      expect(await auditSince(superDecider.adminId, beforeApproval)).toEqual([
        'approval.approve',
        'admin.mfa.reset',
        'approval.execute',
      ]);
      expect(await auditOfApproval(asked.approvalId)).toEqual([
        'admin.mfa.reset.request',
        'approval.approve',
        'admin.mfa.reset',
        'approval.execute',
      ]);
      const row = await adminRow(target.adminId);
      expect(row?.password_change_required).toBe(true);
      expect((await liveSessions(target.adminId)).map((s) => s.revoke_reason)).toEqual([
        'mfa_reset',
      ]);
      const [live] = await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM admin_mfa_factors
        WHERE admin_id = ${target.adminId}::uuid AND revoked_at IS NULL`);
      expect(live?.n).toBe(0);
      expect(ended).toContain(target.adminId);
    });

    test('isActiveSuperAdmin needs an active admin with a live global grant', async () => {
      await database.db.transaction(async (tx) => {
        expect(await isActiveSuperAdmin(tx, superDecider.adminId)).toBe(true);
        expect(await isActiveSuperAdmin(tx, decider.adminId)).toBe(false);
      });
    });
  });

  describe('over HTTP', () => {
    const call = (who: Who, method: string, path: string, body?: unknown) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          cookie: who.cookie,
          'cf-connecting-ip': '203.0.113.12',
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const lock = async (adminId: string, incidentStatus: string | null) =>
      withAdminTx(database, async (tx) => {
        let incident: string | null = null;
        if (incidentStatus) {
          const [row] = await tx.execute<{ id: string }>(sql`
            INSERT INTO security_incidents (title, severity, category, status, contained_at, resolved_at)
            VALUES ('Synthetic lock incident', 3, 'admin_access_abuse', ${incidentStatus},
                    CASE WHEN ${incidentStatus} <> 'open' THEN now() END,
                    CASE WHEN ${incidentStatus} IN ('resolved', 'post_mortem') THEN now() END)
            RETURNING id::text AS id`);
          incident = row?.id ?? null;
        }
        await tx
          .update(adminUsers)
          .set({
            lockedUntil: new Date(Date.now() + 3_600_000),
            lockedAt: new Date(),
            failedLogins: 5,
            lockReason: incident ? 'security_alert' : 'failed_logins',
            lockIncidentId: incident,
          })
          .where(eq(adminUsers.id, adminId));
      });

    test('the list masks e-mail to non-managers and filters, sorts and pages', async () => {
      const asReader = await call(
        reader,
        'GET',
        `/admins?q=${encodeURIComponent(email('manager'))}`,
      );
      expect(asReader.status).toBe(200);
      const readerPage = (await asReader.json()) as { items: { id: string; email: string }[] };
      // An address cannot be looked up by a reader who sees it masked: `q` is a name prefix.
      expect(readerPage.items).toEqual([]);
      const readerByName = await call(
        reader,
        'GET',
        `/admins?q=${encodeURIComponent(`manager ${letters}`.slice(0, 40))}`,
      );
      const namePage = (await readerByName.json()) as { items: { id: string; email: string }[] };
      expect(namePage.items.map((i) => i.id)).toEqual([manager.adminId]);
      expect(namePage.items[0]?.email).toBe(`m***@1minit.com`);

      const asManager = await call(
        manager,
        'GET',
        `/admins?q=${encodeURIComponent(email('manager'))}`,
      );
      const managerPage = (await asManager.json()) as {
        items: {
          email: string;
          roles: { key: string }[];
          mfa: { factors: number; gap: boolean };
          live_sessions: number;
        }[];
      };
      expect(managerPage.items[0]?.email).toBe(email('manager'));
      expect(managerPage.items[0]?.mfa).toMatchObject({ factors: 1, gap: false });
      expect(managerPage.items[0]?.live_sessions).toBeGreaterThan(0);

      const byName = await call(
        manager,
        'GET',
        `/admins?q=reader%20${letters}&sort=display_name:asc`,
      );
      expect(((await byName.json()) as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(
        [reader.adminId],
      );
      const roleKey = `m_views_${letters}`;
      const byRole = await call(manager, 'GET', `/admins?role=${roleKey}&status=active&limit=25`);
      const roleIdsSeen = ((await byRole.json()) as { items: { id: string }[] }).items.map(
        (i) => i.id,
      );
      expect(roleIdsSeen).toContain(reader.adminId);
      expect(roleIdsSeen).not.toContain(manager.adminId);

      for (const query of ['mfa_gap=true', 'mfa_gap=false', 'inactive_days=30', 'country=NG']) {
        const filtered = await call(manager, 'GET', `/admins?${query}&q=x${letters}`);
        expect(filtered.status).toBe(200);
      }
      const badEmail = await call(manager, 'GET', `/admins?q=not@an`);
      expect(((await badEmail.json()) as { items: unknown[] }).items).toEqual([]);
      const badSort = await call(manager, 'GET', '/admins?sort=last_login_at:desc');
      expect(badSort.status).toBe(422);

      const first = await call(manager, 'GET', '/admins?limit=25&sort=display_name:asc');
      const firstPage = (await first.json()) as { next_cursor: string | null; items: unknown[] };
      if (firstPage.next_cursor) {
        const next = await call(
          manager,
          'GET',
          `/admins?limit=25&sort=display_name:asc&cursor=${firstPage.next_cursor}`,
        );
        expect(next.status).toBe(200);
      }
      const forbidden = await call(await makeAdmin('nobody'), 'GET', '/admins');
      expect(forbidden.status).toBe(403);
    });

    test('the detail has the security state and no secrets; unknown is 404', async () => {
      const detail = await call(reader, 'GET', `/admins/${manager.adminId}`);
      expect(detail.status).toBe(200);
      const body = (await detail.json()) as Record<string, unknown> & {
        factors: Record<string, unknown>[];
        lock: { locked: boolean };
      };
      expect(body.email).toBe('m***@1minit.com');
      expect(body.recovery_codes_left).toBe(0);
      expect(body.lock.locked).toBe(false);
      expect(Object.keys(body.factors[0] ?? {}).sort()).toEqual([
        'created_at',
        'id',
        'kind',
        'label',
        'last_used_at',
        'revoked_at',
      ]);
      expect((await call(reader, 'GET', `/admins/${crypto.randomUUID()}`)).status).toBe(404);
    });

    test('writes answer 202 with the request; an address in use is 409', async () => {
      const target = await makeAdmin('httpwrites');
      for (const [method, path, body, action] of [
        [
          'PATCH',
          `/admins/${target.adminId}`,
          { display_name: 'Http Name', reason: REASON },
          'admin.update',
        ],
        ['POST', `/admins/${target.adminId}/suspend`, { reason: REASON }, 'admin.suspend'],
        ['POST', `/admins/${target.adminId}/reset-mfa`, { reason: REASON }, 'admin.mfa.reset'],
        ['POST', `/admins/${target.adminId}/deactivate`, { reason: REASON }, 'admin.deactivate'],
      ] as const) {
        const before = await chainNow();
        const response = await call(manager, method, path, body);
        expect(response.status).toBe(202);
        // MOD-01 API gate item 3: the route writes exactly the request's row.
        expect(await auditSince(manager.adminId, before)).toEqual([`${action}.request`]);
      }
      const beforeInvite = await chainNow();
      const invite = await call(manager, 'POST', '/admins/invite', {
        email: email('httpinvite'),
        full_name: 'Http Invited Admin',
        display_name: 'Http Inv',
        roles: [{ role_id: viewerRole, scope_kind: 'global' }],
        reason: REASON,
      });
      expect(invite.status).toBe(202);
      expect(await auditSince(manager.adminId, beforeInvite)).toEqual(['admin.invite.request']);
      const taken = await call(manager, 'POST', '/admins/invite', {
        email: email('decider'),
        full_name: 'Http Invited Admin',
        display_name: 'Http Inv',
        roles: [{ role_id: viewerRole, scope_kind: 'global' }],
        reason: REASON,
      });
      expect(taken.status).toBe(409);
      const noName = await call(manager, 'PATCH', `/admins/${target.adminId}`, { reason: REASON });
      expect(noName.status).toBe(422);
      const asReader = await call(reader, 'POST', `/admins/${target.adminId}/suspend`, {
        reason: REASON,
      });
      expect(asReader.status).toBe(403);
    });

    test('unlock: at once without an open incident, through approval with one (rule 44)', async () => {
      const plain = await makeAdmin('lockedplain');
      await lock(plain.adminId, null);
      const beforeUnlock = await chainNow();
      const done = await call(decider, 'POST', `/admins/${plain.adminId}/unlock`, {
        reason: REASON,
      });
      expect(done.status).toBe(200);
      // MOD-01 API gate item 3: an unlock at once writes exactly `admin.unlock`.
      expect(await auditSince(decider.adminId, beforeUnlock)).toEqual(['admin.unlock']);
      const row = await adminRow(plain.adminId);
      expect(row?.locked_until).toBeNull();
      expect(row?.failed_logins).toBe(0);
      expect(await auditActions(plain.adminId)).toContain('admin.unlock');
      // Not locked any more.
      expect(
        (await call(decider, 'POST', `/admins/${plain.adminId}/unlock`, { reason: REASON })).status,
      ).toBe(409);

      const closed = await makeAdmin('lockedclosed');
      await lock(closed.adminId, 'resolved');
      expect(
        (await call(decider, 'POST', `/admins/${closed.adminId}/unlock`, { reason: REASON }))
          .status,
      ).toBe(200);

      const held = await makeAdmin('lockedheld');
      await lock(held.adminId, 'contained');
      const beforeAsk = await chainNow();
      const asked = await call(decider, 'POST', `/admins/${held.adminId}/unlock`, {
        reason: REASON,
      });
      expect(asked.status).toBe(202);
      expect(await auditSince(decider.adminId, beforeAsk)).toEqual(['admin.unlock.request']);
      expect((await adminRow(held.adminId))?.locked_until).not.toBeNull();
      const { approval_id } = (await asked.json()) as { approval_id: string };
      const beforeApproval = await chainNow();
      const approved = await access.approvals.approve(actor(superDecider), approval_id, null);
      expect(approved.ok).toBe(true);
      expect(await auditSince(superDecider.adminId, beforeApproval)).toEqual([
        'approval.approve',
        'admin.unlock',
        'approval.execute',
      ]);
      expect(await auditOfApproval(approval_id)).toEqual([
        'admin.unlock.request',
        'approval.approve',
        'admin.unlock',
        'approval.execute',
      ]);
      expect((await adminRow(held.adminId))?.locked_until).toBeNull();

      expect(
        (await call(decider, 'POST', `/admins/${decider.adminId}/unlock`, { reason: REASON }))
          .status,
      ).toBe(403);
      expect(
        (await call(decider, 'POST', `/admins/${crypto.randomUUID()}/unlock`, { reason: REASON }))
          .status,
      ).toBe(404);
    });
  });

  test('GET /me names the inviter (GAP-MOD01-22 (a))', async () => {
    const invitee = await makeAdmin('invitedme');
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUsers)
        .set({ invitedBy: manager.adminId })
        .where(eq(adminUsers.id, invitee.adminId)),
    );
    const me = await access.readMe(invitee.adminId, invitee.sessionId);
    expect(me?.admin.invited_by).toEqual({
      id: manager.adminId,
      display_name: `manager ${letters}`.slice(0, 40),
    });
    const none = await access.readMe(manager.adminId, manager.sessionId);
    expect(none?.admin.invited_by).toBeNull();
  });
});

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { IncidentLinkViewSchema } from '@1minitman/contracts';
import {
  BREAK_GLASS_ACTIVATED,
  BREAK_GLASS_CLOSED,
  createDatabase,
  withAdminTx,
  type Database,
} from '@1minitman/db';
import { acquireSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminMfaFactors,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { runBreakGlass, parseCommand } from '../../cli/break-glass';
import { incidentLinkView } from '../network-incidents';
import { createAdminAccess, type AdminAccess } from './index';
import { writeAudit } from './infrastructure/audit-writer';
import { sessionCookie } from './infrastructure/session-cookie';

// MOD-01-API-09 (c): break-glass (rule 24, [ADM A03g], TRX-123). Activation as an approval, the
// immediate close, the `after.break_glass` tag, the refusals of plain suspend and reactivate, the
// max_holders exclusion end to end (point 17), and the offline CLI. There is only one
// `is_break_glass` row in a database (`uq_one_break_glass`): the test takes the one there, or
// makes it, and leaves it suspended with no open grant, as a sealed account is.

const url = process.env.ADMIN_DATABASE_URL;

describe('the offline CLI arguments', () => {
  const good = ['activate', '--env', 'local', '--custodian', 'Ada One', '--custodian', 'Bo Two'];

  test('a full command parses', () => {
    expect(parseCommand([...good, '--reason', 'Every super admin is locked out'])).toEqual({
      verb: 'activate',
      env: 'local',
      custodians: ['Ada One', 'Bo Two'],
      reason: 'Every super admin is locked out',
    });
  });

  test('each missing or wrong part is named', () => {
    const reason = ['--reason', 'Every super admin is locked out'];
    expect(parseCommand(['open', ...good.slice(1), ...reason])).toBe(
      'give one of: activate, close',
    );
    expect(parseCommand([...good, 'extra', ...reason])).toBe('give one of: activate, close');
    expect(
      parseCommand(['close', '--custodian', 'Ada One', '--custodian', 'Bo Two', ...reason]),
    ).toBe('give --env');
    expect(parseCommand([...good.slice(0, 5), ...reason])).toBe('give two --custodian names');
    expect(
      parseCommand([
        'close',
        '--env',
        'local',
        '--custodian',
        'Ada',
        '--custodian',
        'ada',
        ...reason,
      ]),
    ).toBe('the two custodians are two different people');
    expect(
      parseCommand(['close', '--env', 'local', '--custodian', 'A', '--custodian', 'Bo', ...reason]),
    ).toBe("a custodian's name is 2 to 120 characters");
    expect(parseCommand([...good, '--reason', 'no'])).toBe('give --reason of 5 to 2000 characters');
    expect(parseCommand([...good, '--unknown', 'x'])).toContain('--unknown');
  });

  test('wrong arguments exit 2 with the usage, which says who runs it', async () => {
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(await runBreakGlass(['activate'], {}, io)).toBe(2);
    expect(lines.join('\n')).toContain(
      'On staging and production the owner runs this, never an agent.',
    );
  });

  test('no database URL exits 1', async () => {
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(
      await runBreakGlass([...good, '--reason', 'Every super admin is locked out'], {}, io),
    ).toBe(1);
    expect(lines).toEqual(['refused: ADMIN_DATABASE_URL is not set']);
  });
});

describe.skipIf(!url)('break-glass on PostgreSQL (MOD-01-API-09 (c), rule 24)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const ended: string[] = [];
  const REASON = 'A synthetic emergency for the break-glass test';
  let superRole = '';
  let account = '';

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }

  const sessionFor = async (adminId: string): Promise<Who> => {
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(and(eq(adminMfaFactors.adminId, adminId), isNull(adminMfaFactors.revokedAt)))
      .limit(1);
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

  const makeAdmin = async (label: string, roles: string[] = []): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Break Glass Admin',
          displayName: `${label} ${run}`.slice(0, 40),
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user!.id;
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
    return sessionFor(adminId);
  };

  /** The account as a sealed one is: suspended, unlocked, no open grant, no live session. */
  const seal = () =>
    withAdminTx(database, async (tx) => {
      await tx.execute(sql`
        UPDATE admin_user_roles SET revoked_at = now()
        WHERE admin_id = ${account}::uuid AND revoked_at IS NULL`);
      await tx.execute(sql`
        UPDATE admin_sessions SET revoked_at = now(), revoke_reason = 'test_cleanup'
        WHERE admin_id = ${account}::uuid AND revoked_at IS NULL`);
      await tx.execute(sql`
        UPDATE admin_users SET status = 'suspended', locked_until = NULL, locked_at = NULL,
          locked_by = NULL, lock_reason = NULL, lock_incident_id = NULL,
          password_change_required = false
        WHERE id = ${account}::uuid`);
    });

  let requester: Who;
  let approver: Who;
  let bystander: Who;

  let releaseLock: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    // There is one break-glass account per database, and the worker's expiry suite and this one
    // both drive it: each holds the shared lock for its whole run (MOD-00-QA-followup-shared-db-sweep).
    releaseLock = await acquireSharedTablesLock(url);
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({
      appEnv: 'local',
      database,
      sessionsEnded: (adminId) => {
        ended.push(adminId);
        return Promise.resolve();
      },
    });
    superRole =
      (
        await database.db
          .select({ id: adminRoles.id })
          .from(adminRoles)
          .where(eq(adminRoles.key, 'super_admin'))
      )[0]?.id ?? '';
    const [existing] = await database.db
      .select({ id: adminUsers.id })
      .from(adminUsers)
      .where(eq(adminUsers.isBreakGlass, true));
    if (existing) {
      account = existing.id;
      const [factor] = await database.db
        .select({ id: adminMfaFactors.id })
        .from(adminMfaFactors)
        .where(and(eq(adminMfaFactors.adminId, account), isNull(adminMfaFactors.revokedAt)))
        .limit(1);
      if (!factor) {
        await withAdminTx(database, (tx) =>
          tx.insert(adminMfaFactors).values({
            adminId: account,
            kind: 'webauthn',
            label: 'test key',
            // A valid passkey row (admin_mfa_factors_check1): the worker suite may have made the
            // account without a factor, and the account holds no authenticator app (TRX-123 (8)).
            webauthnCredentialId: new Uint8Array(randomBytes(16)),
            webauthnPublicKey: new Uint8Array(randomBytes(32)),
            webauthnSignCount: 0,
            confirmedAt: new Date(),
          }),
        );
      }
    } else {
      account = await withAdminTx(database, async (tx) => {
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: `break-glass.${run}@1minit.com`,
            fullName: 'Synthetic Break Glass Account',
            displayName: 'Break glass',
            status: 'suspended',
            passwordHash: 'synthetic-not-a-real-hash',
            passwordSetAt: new Date(),
            isBreakGlass: true,
          })
          .returning({ id: adminUsers.id });
        await tx.insert(adminMfaFactors).values({
          adminId: user!.id,
          kind: 'totp',
          label: 'test key',
          totpSecretEnc: new Uint8Array([1]),
          confirmedAt: new Date(),
        });
        return user!.id;
      });
    }
    await seal();
    requester = await makeAdmin('bg-requester', [superRole]);
    approver = await makeAdmin('bg-approver', [superRole]);
    bystander = await makeAdmin('bg-bystander');
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: {
          readMe: access.readMe,
          approvals: access.approvals,
          breakGlass: access.breakGlass,
        },
      },
    });
  }, 120_000);

  afterAll(async () => {
    await seal();
    await withAdminTx(database, async (tx) => {
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
    await releaseLock?.();
  });

  const post = (who: Who, path: string, body: unknown) =>
    app.request(`/admin/v1${path}`, {
      method: 'POST',
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.40',
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.40', userAgent: 'break-glass-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  const accountRow = async () =>
    (
      await database.db.execute<{
        status: string;
        lock_reason: string | null;
        lock_incident_id: string | null;
        password_change_required: boolean;
      }>(sql`
        SELECT status::text AS status, lock_reason, lock_incident_id::text AS lock_incident_id,
               password_change_required
        FROM admin_users WHERE id = ${account}::uuid`)
    )[0]!;

  const openGrants = async () =>
    database.db.execute<{
      id: string;
      expires_at: string;
      granted_at: string;
      by: string | null;
    }>(sql`
      SELECT id::text AS id, expires_at::text AS expires_at, granted_at::text AS granted_at,
             granted_by::text AS by
      FROM admin_user_roles
      WHERE admin_id = ${account}::uuid AND is_break_glass AND revoked_at IS NULL`);

  const notes = async (type: string, grantId: string) =>
    (
      await database.db.execute<{ admin_id: string; priority: number; link: string }>(sql`
        SELECT admin_id::text AS admin_id, priority, link FROM admin_notifications
        WHERE type = ${type} AND dedupe_key = ${`${type}:${grantId}`}`)
    ).map((row) => row.admin_id);

  const auditRows = async (action: string, targetId: string) =>
    database.db.execute<{
      actor_kind: string;
      admin_id: string | null;
      reason: string | null;
      after: Record<string, unknown> | null;
      approval_id: string | null;
    }>(sql`
      SELECT actor_kind::text AS actor_kind, admin_id::text AS admin_id, reason, after,
             approval_id::text AS approval_id
      FROM admin_audit_log WHERE action = ${action} AND target_id = ${targetId}
      ORDER BY id DESC`);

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

  /** Opens through the routes and an approval; the grant and what each step audited. */
  const activate = async () => {
    const beforeRequest = await chainNow();
    const asked = await post(requester, '/break-glass/activate', { reason: REASON });
    expect(asked.status).toBe(202);
    const requested = await auditSince(requester.adminId, beforeRequest);
    const { approval_id } = (await asked.json()) as { approval_id: string };
    const beforeApproval = await chainNow();
    const approved = await access.approvals.approve(actor(approver), approval_id, null);
    expect(approved.ok).toBe(true);
    const executed = await auditSince(approver.adminId, beforeApproval);
    const [grant] = await openGrants();
    return { approvalId: approval_id, grant: grant!, requested, executed };
  };

  test('activation needs security.break_glass', async () => {
    const refused = await post(bystander, '/break-glass/activate', { reason: REASON });
    expect(refused.status).toBe(403);
    expect(await openGrants()).toHaveLength(0);
  });

  test('activation is approved by a second super admin: 4 hours, everyone told', async () => {
    const { approvalId, grant, requested, executed: approvedAudit } = await activate();
    // MOD-01 API gate item 3: the request, the approval and the execution, exactly.
    expect(requested).toEqual(['breakglass.activate.request']);
    expect(approvedAudit).toEqual(['approval.approve', 'breakglass.activate', 'approval.execute']);
    expect(await auditOfApproval(approvalId)).toEqual([
      'breakglass.activate.request',
      'approval.approve',
      'breakglass.activate',
      'approval.execute',
    ]);
    expect((await accountRow()).status).toBe('active');
    expect(grant.by).toBe(requester.adminId);
    const hours =
      (new Date(grant.expires_at).getTime() - new Date(grant.granted_at).getTime()) / 3_600_000;
    expect(hours).toBe(4);
    const told = await notes(BREAK_GLASS_ACTIVATED, grant.id);
    expect(told).toEqual(expect.arrayContaining([requester.adminId, approver.adminId]));
    expect(told).not.toContain(account);
    expect(told).not.toContain(bystander.adminId);
    const [executed] = await auditRows('breakglass.activate', account);
    expect(executed).toMatchObject({ approval_id: approvalId, admin_id: approver.adminId });
    expect(executed!.after).toMatchObject({ status: 'active', grant_id: grant.id });
    // The approver is not the break-glass account: no tag.
    expect(executed!.after).not.toHaveProperty('break_glass');
  });

  test('a second activation while a grant is open is 409', async () => {
    const refused = await post(requester, '/break-glass/activate', { reason: REASON });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { cause: string }).cause).toBe('live_grant');
  });

  test('point 17: the open break-glass grant takes no super_admin place', async () => {
    const holders = await database.db.execute<{ used: number }>(sql`
      SELECT count(DISTINCT g.admin_id)::int AS used FROM admin_user_roles g
      WHERE g.role_id = ${superRole}::uuid AND g.revoked_at IS NULL AND NOT g.is_break_glass
        AND (g.expires_at IS NULL OR g.expires_at > now())`);
    const used = holders[0]!.used;
    const newcomer = await makeAdmin('bg-newcomer');
    const asked = await access.approvals.request(actor(requester), {
      action: 'grant.create',
      targetId: newcomer.adminId,
      change: {
        role_id: superRole,
        scope_kind: 'global',
        scope_value: null,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      },
      reason: REASON,
    });
    // Two super admins hold the role besides the break-glass account; counting its grant would
    // report one more.
    if (asked.ok) {
      expect(used).toBeLessThan(2);
      await access.approvals.cancel(actor(requester), asked.approvalId);
    } else {
      expect(asked).toMatchObject({ code: 'illegal_state', details: { limit: 2, used } });
    }
  });

  test('every action of the break-glass account carries after.break_glass, others none', async () => {
    const own = await withAdminTx(database, (tx) =>
      writeAudit(
        tx,
        { actorKind: 'admin', adminId: account },
        { action: 'admin.profile.view', targetType: 'admin_user', targetId: account },
      ),
    );
    const other = await withAdminTx(database, (tx) =>
      writeAudit(
        tx,
        { actorKind: 'admin', adminId: requester.adminId },
        {
          action: 'admin.profile.view',
          targetType: 'admin_user',
          targetId: account,
          after: { status: 'active' },
          plain: ['status'],
        },
      ),
    );
    const rows = await database.db.execute<{
      id: number;
      after: Record<string, unknown> | null;
    }>(sql`
      SELECT id, after FROM admin_audit_log WHERE id IN (${own.id}, ${other.id}) ORDER BY id`);
    expect(rows.map((row) => row.after)).toEqual([{ break_glass: true }, { status: 'active' }]);
  });

  test('a plain suspend of the open break-glass account is refused', async () => {
    const suspend = await access.approvals.request(actor(requester), {
      action: 'admin.suspend',
      targetId: account,
      change: {},
      reason: REASON,
    });
    expect(suspend).toMatchObject({
      ok: false,
      code: 'illegal_state',
      details: { cause: 'break_glass' },
    });
  });

  test('a grant to the open break-glass account is refused; it holds only its own', async () => {
    const asked = await access.approvals.request(actor(requester), {
      action: 'grant.create',
      targetId: account,
      change: { role_id: superRole, scope_kind: 'global', scope_value: null, expires_at: null },
      reason: REASON,
    });
    expect(asked).toMatchObject({
      ok: false,
      code: 'illegal_state',
      details: { cause: 'break_glass' },
    });
  });

  test('a plain deactivation of the break-glass account is refused', async () => {
    const deactivate = await access.approvals.request(actor(requester), {
      action: 'admin.deactivate',
      targetId: account,
      change: { reassign_to: null },
      reason: REASON,
    });
    expect(deactivate).toMatchObject({
      ok: false,
      code: 'illegal_state',
      details: { cause: 'break_glass' },
    });
  });

  test('the break-glass session closes itself: everything ends, an incident opens', async () => {
    const [grant] = await openGrants();
    // A plain grant made some other way (not through grant.create) does not outlive the close.
    const [otherRole] = await database.db
      .select({ id: adminRoles.id })
      .from(adminRoles)
      .where(sql`${adminRoles.key} <> 'super_admin'`)
      .limit(1);
    const [plain] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUserRoles)
        .values({ adminId: account, roleId: otherRole!.id, scopeKind: 'global' })
        .returning({ id: adminUserRoles.id }),
    );
    const self = await sessionFor(account);
    const beforeClose = await chainNow();
    const closed = await post(self, '/break-glass/close', { reason: REASON });
    expect(closed.status).toBe(200);
    // MOD-01 API gate item 3: everything the close wrote, exactly.
    expect(await auditSince(account, beforeClose)).toEqual([
      'security.incident.create',
      'breakglass.close',
    ]);
    const body = (await closed.json()) as {
      admin_id: string;
      grant_id: string;
      incident_id: string;
      sessions_ended: number;
    };
    expect(body).toMatchObject({ admin_id: account, grant_id: grant!.id, sessions_ended: 1 });
    expect(closed.headers.getSetCookie().join(';')).toContain('Max-Age=0');
    expect(ended).toContain(account);
    expect(await openGrants()).toHaveLength(0);
    expect(await accountRow()).toEqual({
      status: 'suspended',
      lock_reason: 'break_glass_close',
      lock_incident_id: body.incident_id,
      password_change_required: true,
    });
    const [incident] = await database.db.execute<{ category: string; links: unknown[] }>(sql`
      SELECT category, links FROM security_incidents WHERE id = ${body.incident_id}::uuid`);
    expect(incident!.category).toBe('admin_access_abuse');
    expect(incident!.links).toEqual([
      { type: 'admin_user_role', id: grant!.id },
      expect.objectContaining({ type: 'admin_audit_range', admin_id: account }),
    ]);
    // P-1352 (TRX-1127): `closeBreakGlass`'s links, as the incident register answers them, keep
    // the contract (each `from`/`to` an ISO time in UTC, the range forward).
    const answered = (incident!.links as Record<string, unknown>[]).map(incidentLinkView);
    for (const link of answered) {
      expect(IncidentLinkViewSchema.safeParse(link).success).toBe(true);
    }
    const range = answered[1] as { from: string; to: string };
    expect(range.from).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(range.to).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(range.from)).toBeLessThanOrEqual(Date.parse(range.to));
    const told = await notes(BREAK_GLASS_CLOSED, grant!.id);
    expect(told).toEqual(expect.arrayContaining([requester.adminId, approver.adminId]));
    const [row] = await auditRows('breakglass.close', account);
    expect(row).toMatchObject({ actor_kind: 'admin', admin_id: account, reason: REASON });
    expect(row!.after).toMatchObject({
      cause: 'closed',
      status: 'suspended',
      other_grants_revoked: 1,
      break_glass: true,
    });
    const [left] = await database.db.execute<{ revoked: boolean }>(sql`
      SELECT revoked_at IS NOT NULL AS revoked FROM admin_user_roles WHERE id = ${plain!.id}::uuid`);
    expect(left!.revoked).toBe(true);
  });

  test('a re-invite of the break-glass account is refused, even once deactivated', async () => {
    const [row] = await database.db.execute<{ email: string }>(sql`
      SELECT email::text AS email FROM admin_users WHERE id = ${account}::uuid`);
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE admin_users SET status = 'deactivated' WHERE id = ${account}::uuid`),
    );
    try {
      const invite = await access.approvals.request(actor(requester), {
        action: 'admin.invite',
        targetId: account,
        change: {
          email: row!.email,
          full_name: 'Synthetic Break Glass Account',
          display_name: 'Break glass',
          roles: [
            { role_id: superRole, scope_kind: 'global', scope_value: null, expires_at: null },
          ],
        },
        reason: REASON,
      });
      expect(invite).toMatchObject({
        ok: false,
        code: 'illegal_state',
        details: { cause: 'break_glass' },
      });
    } finally {
      await seal();
    }
  });

  test('closing with no open grant is 409; a plain reactivation is refused', async () => {
    const refused = await post(requester, '/break-glass/close', { reason: REASON });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { cause: string }).cause).toBe('not_open');
    const reactivate = await access.approvals.request(actor(requester), {
      action: 'admin.reactivate',
      targetId: account,
      change: {},
      reason: REASON,
    });
    expect(reactivate).toMatchObject({ ok: false, details: { cause: 'break_glass' } });
  });

  test('another super admin closes it; an approval left over refuses once the state moved', async () => {
    await seal();
    const { grant } = await activate();
    // A request made now sees an open grant and is refused at once.
    const late = await post(requester, '/break-glass/activate', { reason: REASON });
    expect(late.status).toBe(409);
    const beforeClose = await chainNow();
    const closed = await post(approver, '/break-glass/close', { reason: REASON });
    expect(closed.status).toBe(200);
    expect(closed.headers.getSetCookie()).toEqual([]);
    expect(await auditSince(approver.adminId, beforeClose)).toEqual([
      'security.incident.create',
      'breakglass.close',
    ]);
    const [row] = await auditRows('breakglass.close', account);
    expect(row).toMatchObject({ admin_id: approver.adminId });
    expect(row!.after).not.toHaveProperty('break_glass');
    expect(row!.after).toMatchObject({ grant_id: grant.id });
  });

  test('a pending activation is refused when the account changed before approval (rule 34)', async () => {
    await seal();
    const asked = await post(requester, '/break-glass/activate', { reason: REASON });
    const { approval_id } = (await asked.json()) as { approval_id: string };
    // Meanwhile the custodians opened it offline.
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    const reported = (await database.db.execute<{ env: string }>(sql`SELECT app_env() AS env`))[0]!
      .env;
    const argv = (verb: string, env = reported) => [
      verb,
      '--env',
      env,
      '--custodian',
      'Custodian One',
      '--custodian',
      'Custodian Two',
      '--reason',
      REASON,
    ];
    const command = argv('activate');
    expect(await runBreakGlass(command, { ADMIN_DATABASE_URL: url }, io)).toBe(0);
    expect(lines[0]).toMatch(/^Opened until /);
    const approved = await access.approvals.approve(actor(approver), approval_id, null);
    expect(approved.ok).toBe(false);
    const [offline] = await auditRows('breakglass.activate', account);
    expect(offline).toMatchObject({ actor_kind: 'system', admin_id: null, reason: REASON });
    expect(offline!.after).toMatchObject({
      offline: true,
      custodians: ['Custodian One', 'Custodian Two'],
    });

    // The CLI refuses a second opening, and a wrong --env, then closes.
    lines.length = 0;
    expect(await runBreakGlass(command, { ADMIN_DATABASE_URL: url }, io)).toBe(1);
    expect(lines).toEqual(['refused: a break-glass grant is still open; close it first']);
    lines.length = 0;
    const wrong = argv('close', `${reported}x`);
    expect(await runBreakGlass(wrong, { ADMIN_DATABASE_URL: url }, io)).toBe(1);
    expect(lines[0]).toContain(`but the database reports ${reported}`);
    lines.length = 0;
    const close = argv('close');
    expect(await runBreakGlass(close, { ADMIN_DATABASE_URL: url }, io)).toBe(0);
    expect(lines[0]).toMatch(/^Closed; 0 sessions ended; incident /);
    const [closedRow] = await auditRows('breakglass.close', account);
    expect(closedRow).toMatchObject({ actor_kind: 'system' });
    expect(closedRow!.after).toMatchObject({
      offline: true,
      custodians: ['Custodian One', 'Custodian Two'],
    });
    lines.length = 0;
    expect(await runBreakGlass(close, { ADMIN_DATABASE_URL: url }, io)).toBe(1);
    expect(lines).toEqual(['refused: no break-glass grant is open']);
  });
});

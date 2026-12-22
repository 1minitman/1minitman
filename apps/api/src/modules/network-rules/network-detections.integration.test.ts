import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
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
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { registerPlatformExecutors } from '../platform-config';
import { createDetectionStore, createIpRuleReads, registerIpRuleExecutors } from './index';
import { HELD_THIRDS, freeOctet } from './network-bands.test-support';

// MOD-17-API-04, second part, on PostgreSQL (P-0781, TRX-556): detections, proposals, dismissal and
// responses through the app on the admin login, with MOD-01's engine and the two response
// executors (IP rules, MOD-02's rate limits). Plan rules 1, 2 and 7, GAP-MOD17-06 and the
// coordinator's rulings (d) and (e) of 21 Dec 2026, each named in a test title. Detections are
// written by the test; every row is removed afterwards. A rate-limit response is asked and closed
// here, never approved, so no seeded policy changes.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(adminUrl);
const DAY = 86_400_000;
const REASON = 'Synthetic credential stuffing burst';

describe.skipIf(!ready)('detections and responses on PostgreSQL (MOD-17-API-04)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  // Set in beforeAll: this file's band of 198.19, none of it held already (P-0838).
  let octet = 0;
  const admins: string[] = [];
  const roleIds: string[] = [];
  const detections: string[] = [];
  let seq = 0;

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let responder: Who;
  let decider: Who;
  let reader: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${name}_${letters}`,
          name: `Test ${name}`,
          description: 'detections test',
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

  const makeAdmin = async (label: string, roleId: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `detect.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Network Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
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
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE admin_sessions SET reauth_at = now(), ip = '203.0.113.9'::inet
                      WHERE id = ${issued.sessionId}::uuid`),
    );
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  /** A detection the job would write: an IP prefix by default. */
  const detection = async (subjectKind = 'ip_prefix', subjectValue?: string) => {
    seq += 1;
    const value = subjectValue ?? `198.19.${(octet + seq) % 256}.0/24`;
    const [row] = (await database.db.execute(sql`
      INSERT INTO security_detections (rule_key, subject_kind, subject_value, window_start, window_end,
                                       evidence)
      VALUES ('credential_stuffing', ${subjectKind}, ${value}, now() - interval '5 minutes', now(),
              '{"attempts": 120}'::jsonb)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    detections.push(row!.id);
    return row!.id;
  };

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
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
  const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
  const propose = (id: string, body: Record<string, unknown>, who = responder) =>
    call(who, 'POST', `/network/detections/${id}/propose`, { reason: REASON, ...body });
  const block = (id: string, who = responder) =>
    propose(id, { type: 'block_ip', scope: 'api', expires_at: inDays(7) }, who);
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'detections-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });
  const detectionRow = async (id: string) =>
    (
      (await database.db.execute(sql`
        SELECT status, response_approval_id::text AS response_approval_id, resolved_by::text AS resolved_by
          FROM security_detections WHERE id = ${id}::uuid`)) as unknown as {
        status: string;
        response_approval_id: string | null;
        resolved_by: string | null;
      }[]
    )[0]!;
  const listed = async (id: string) =>
    (
      (await json(await call(reader, 'GET', '/network/detections?limit=100'))).items as {
        id: string;
        status: string;
        response_state: string | null;
      }[]
    ).find((d) => d.id === id);
  const auditsOn = async (id: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, id))
        .orderBy(asc(adminAuditLog.id))
    ).map((r) => r.action);

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerIpRuleExecutors(access.approvalRegistry);
    registerPlatformExecutors(access.approvalRegistry);
    octet = freeOctet(
      (await withAdminTx(database, (tx) => tx.execute(HELD_THIRDS))) as unknown as {
        third: number;
      }[],
      130,
      240,
      8,
    );
    responder = await makeAdmin(
      'responder',
      await role('respond', ['network.respond', 'network.read']),
    );
    decider = await makeAdmin(
      'decider',
      await role('decider', [
        'approvals.decide',
        'security.ip_lists',
        'security.rate_limits',
        'network.read',
      ]),
    );
    reader = await makeAdmin('reader', await role('reader', ['network.read']));
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        networkIpRules: createIpRuleReads(database),
        networkDetections: createDetectionStore(database),
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = `{${detections.join(',')}}`;
          await tx.execute(
            sql`DELETE FROM ip_access_rules WHERE detection_id = ANY(${ids}::uuid[])`,
          );
          // The detection's link to its approval is RESTRICT (0188): the detection goes first.
          await tx.execute(sql`DELETE FROM security_detections WHERE id = ANY(${ids}::uuid[])`);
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
      adminUrl,
    );
    await database.close();
  });

  test('rules 2 and 7: a block proposed by network.respond links the detection at once; approved by a holder of security.ip_lists it writes the rule; the responder cannot approve', async () => {
    const id = await detection();
    const asked = await block(id);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    expect(await detectionRow(id)).toMatchObject({
      status: 'responded',
      response_approval_id: approvalId,
      resolved_by: responder.adminId,
    });
    expect(await auditsOn(id)).toEqual(['network.response.propose']);
    expect(await listed(id)).toMatchObject({ status: 'responded', response_state: 'pending' });
    // network.respond alone may not decide it (rule 2).
    expect(await access.approvals.approve(actor(responder), approvalId, null)).toMatchObject({
      ok: false,
    });
    expect(await access.approvals.approve(actor(decider), approvalId, null)).toMatchObject({
      ok: true,
    });
    const [rule] = (await database.db.execute(sql`
      SELECT list::text AS list, scope, cidr::text AS cidr FROM ip_access_rules
       WHERE detection_id = ${id}::uuid`)) as unknown as {
      list: string;
      scope: string;
      cidr: string;
    }[];
    expect(rule).toEqual({
      list: 'deny',
      scope: 'api',
      cidr: `198.19.${(octet + seq) % 256}.0/24`,
    });
    expect(await listed(id)).toMatchObject({ status: 'responded', response_state: 'executed' });
    const responses = await json(await call(reader, 'GET', '/network/responses?limit=100'));
    expect(
      (
        responses.items as {
          approval_id: string;
          state: string;
          type: string;
          detection: { id: string };
        }[]
      ).find((r) => r.approval_id === approvalId),
    ).toMatchObject({ state: 'executed', type: 'ip_rule', detection: { id } });
  });

  test('ruling (e): a rejected response reopens its detection; a cancelled one too', async () => {
    const id = await detection();
    const rejected = (await json(await block(id))).approval_id as string;
    expect(
      await access.approvals.reject(actor(decider), rejected, 'Not this range.'),
    ).toMatchObject({ ok: true });
    expect(await detectionRow(id)).toEqual({
      status: 'open',
      response_approval_id: null,
      resolved_by: null,
    });
    const cancelled = (await json(await block(id))).approval_id as string;
    expect(await access.approvals.cancel(actor(responder), cancelled)).toMatchObject({ ok: true });
    expect((await detectionRow(id)).status).toBe('open');
  });

  test('ruling (e): an expired response shows as expired and the detection may be proposed again, replacing the link', async () => {
    const id = await detection();
    const first = (await json(await block(id))).approval_id as string;
    // While it stands, a second proposal and a dismissal are refused.
    expect((await json(await block(id))).reason).toBe('illegal_state');
    expect(
      (await call(responder, 'POST', `/network/detections/${id}/dismiss`, { reason: REASON }))
        .status,
    ).toBe(409);
    await database.db.execute(
      sql`UPDATE admin_approvals SET expires_at = now() - interval '1 second' WHERE id = ${first}::uuid`,
    );
    expect(await listed(id)).toMatchObject({ status: 'responded', response_state: 'expired' });
    const second = await block(id);
    expect(second.status).toBe(202);
    expect((await detectionRow(id)).response_approval_id).toBe(
      (await json(second)).approval_id as string,
    );
  });

  test('GAP-MOD17-06: an open detection is dismissed with its audit row; a dismissed one takes no response and no second dismissal', async () => {
    const id = await detection();
    const dismissed = await call(responder, 'POST', `/network/detections/${id}/dismiss`, {
      reason: REASON,
    });
    expect(dismissed.status).toBe(200);
    expect(await json(dismissed)).toMatchObject({
      id,
      status: 'dismissed',
      resolved_by: responder.adminId,
    });
    expect(await auditsOn(id)).toEqual(['security.detection.dismiss']);
    expect(
      (await call(responder, 'POST', `/network/detections/${id}/dismiss`, { reason: REASON }))
        .status,
    ).toBe(409);
    expect((await json(await block(id))).reason).toBe('illegal_state');
    expect(
      (
        await call(responder, 'POST', `/network/detections/${crypto.randomUUID()}/dismiss`, {
          reason: REASON,
        })
      ).status,
    ).toBe(404);
  });

  test("ruling (d): a rate-limit response files MOD-02's request with the detection; an IP rule answers only an IP prefix", async () => {
    const id = await detection('identifier_hash', `h${letters}${run}`);
    expect(
      (await propose(id, { type: 'block_ip', scope: 'api', expires_at: inDays(1) })).status,
    ).toBe(422);
    const asked = await propose(id, {
      type: 'rate_limit',
      policy_key: 'admin.login',
      max_requests: 5,
    });
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    const [approval] = (await database.db.execute(sql`
      SELECT action, target_id, permission_key, payload FROM admin_approvals WHERE id = ${approvalId}::uuid`)) as unknown as {
      action: string;
      target_id: string;
      permission_key: string;
      payload: { after: Record<string, unknown> };
    }[];
    expect(approval).toMatchObject({
      action: 'security.rate_limit.update',
      target_id: 'admin.login',
      permission_key: 'security.rate_limits',
    });
    expect(approval!.payload.after).toEqual({ max_requests: 5, detection_id: id });
    expect(await detectionRow(id)).toMatchObject({
      status: 'responded',
      response_approval_id: approvalId,
    });
    // Closed without a change to the seeded policy.
    expect(await access.approvals.reject(actor(decider), approvalId, 'Not now.')).toMatchObject({
      ok: true,
    });
    expect((await detectionRow(id)).status).toBe('open');
  });

  test('ruling (d): a rate-limit request without a detection is unchanged: no link and no proposal audit', async () => {
    const asked = await access.approvals.request(actor(decider), {
      action: 'security.rate_limit.update',
      targetId: 'admin.login',
      change: { max_requests: 6 },
      reason: REASON,
    });
    expect(asked).toMatchObject({ ok: true });
    const approvalId =
      (asked as { approvalId?: string; approval_id?: string }).approvalId ??
      (asked as { approval_id?: string }).approval_id!;
    const audits = await database.db
      .select({ action: adminAuditLog.action })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.approvalId, approvalId));
    expect(audits.map((a) => a.action)).toEqual(['security.rate_limit.update.request']);
    expect(await access.approvals.cancel(actor(decider), approvalId)).toMatchObject({ ok: true });
  });

  test('rule 1: network.read lists detections and responses and cannot propose or dismiss', async () => {
    const id = await detection();
    expect((await call(reader, 'GET', '/network/detections?status=open')).status).toBe(200);
    expect((await call(reader, 'GET', '/network/responses?state=pending')).status).toBe(200);
    expect((await block(id, reader)).status).toBe(403);
    expect(
      (await call(reader, 'POST', `/network/detections/${id}/dismiss`, { reason: REASON })).status,
    ).toBe(403);
  });
});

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
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createAdminPrivacyRequestStore, registerBirthDateRectifyExecutor } from './index';

// MOD-16 rule 28 on PostgreSQL (P-0757, TRX-534, migration 0221): a member's birth date is
// rectified only from a privacy request with evidence and approval, through the app on the admin
// login with MOD-01's approval engine. Coordinator rulings of 21 Dec 2026 (A–E), each named in a
// test title. The approver holds `approvals.decide` and `privacy.rectify`, as only a super admin
// does among the seeded roles ("approvals by super_admin until the owner grants approvals.decide
// to privacy_officer"). Every member, request, role and hold is made here and removed afterwards.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && ownerUrl);
const REASON = 'Passport shows a different birth date';
const BORN = '1995-05-05';
const LOCKED = '2025-06-01T00:00:00Z';

describe.skipIf(!ready)('birth-date rectification on PostgreSQL (MOD-16 rule 28)', () => {
  let database: Database;
  let access: AdminAccess;
  let adminApp: ReturnType<typeof createApp>;
  const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const users: string[] = [];
  const admins: string[] = [];
  const roleIds: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let officer: Who;
  let decider: Who;
  let bare: Who;
  let auditor: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'rectify test' })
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
          email: `rectify.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Privacy Admin',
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
    // `privacy.rectify` asks for a fresh step-up (migration 0221): the session has one.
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

  /** A member with a profile born `BORN`, whose birth date was locked on `LOCKED`. */
  const addMember = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`rectify.${run}.${users.length}@example.test`}, 'Ada', 'active', 10)
      RETURNING id::text AS id`;
    users.push(row!.id);
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, birth_date_locked_at, gender, interested_in,
                            intention)
      VALUES (${row!.id}::uuid, ${`Rc${letters}${users.length}`}, ${BORN}::date,
              ${LOCKED}::timestamptz, 'woman', 'men', 'long_term')`;
    return row!.id;
  };

  /** A rectify request for the birth date; by default e-mailed, identity recorded, with evidence. */
  const request = async (
    member: string,
    over: {
      kind?: string;
      field?: string;
      identity?: boolean;
      evidence?: boolean;
      status?: string;
    } = {},
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO privacy_requests (user_id, kind, field, due_at, source, status, identity_verified_at)
      VALUES (${member}::uuid, ${over.kind ?? 'rectify'}::privacy_request_t,
              ${over.field ?? 'birth_date'}, now() + interval '30 days', 'email',
              ${over.status ?? 'open'},
              ${over.identity === false ? null : new Date().toISOString()}::timestamptz)
      RETURNING id::text AS id`;
    // Evidence as P-0759 leaves it: a processed file of this request on its list (0222's guard
    // takes only those).
    if (over.evidence !== false) {
      const file = crypto.randomUUID();
      await owner`
        INSERT INTO privacy_evidence (id, request_id, storage_key, mime_type, bytes, sha256, status)
        VALUES (${file}::uuid, ${row!.id}::uuid, ${`privacy/${row!.id}/${file}`}, 'image/jpeg', 10,
                ${'a'.repeat(64)}, 'active')`;
      await owner`
        UPDATE privacy_requests SET evidence_media_ids = ${`{${file}}`}::uuid[]
         WHERE id = ${row!.id}::uuid`;
    }
    return row!.id;
  };

  const call = (who: Who, method: string, path: string, body?: unknown) =>
    adminApp.request(`/admin/v1${path}`, {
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
  const ask = (id: string, birthDate: string, who = officer) =>
    call(who, 'POST', `/privacy/requests/${id}/rectify-birth-date`, {
      birth_date: birthDate,
      reason: REASON,
    });
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'rectify-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });
  const approve = (approvalId: string, who = decider) =>
    access.approvals.approve(actor(who), approvalId, null);
  const bornOn = async (member: string) =>
    (
      await owner<{ d: string }[]>`
        SELECT birth_date::text AS d FROM profiles WHERE user_id = ${member}::uuid`
    )[0]!.d;
  const requestRow = async (id: string) =>
    (
      await owner<{ status: string; notes: string | null; handled_by: string | null }[]>`
        SELECT status, notes, handled_by::text AS handled_by FROM privacy_requests
         WHERE id = ${id}::uuid`
    )[0]!;
  const auditRows = async (targetId: string) =>
    database.db
      .select({
        action: adminAuditLog.action,
        before: adminAuditLog.before,
        after: adminAuditLog.after,
      })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.targetId, targetId))
      .orderBy(asc(adminAuditLog.id));
  // The problem document names its registry code `reason` (1MM-STD-13 §2.1).
  const problemOf = async (res: Response) => ({
    status: res.status,
    code: (await json(res)).reason,
  });

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerBirthDateRectifyExecutor(access.approvalRegistry);
    officer = await makeAdmin('officer', await role('officer', ['privacy.rectify']));
    decider = await makeAdmin(
      'decider',
      await role('decider', ['approvals.decide', 'privacy.rectify']),
    );
    bare = await makeAdmin('bare', await role('reader', ['privacy.requests']));
    // Reads every approval (approvals.read) but holds no privacy.rectify.
    auditor = await makeAdmin('auditor', await role('auditor', ['approvals.read']));
    const base = testAppDeps();
    adminApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        privacyRequests: createAdminPrivacyRequestStore(database),
      },
    });
  });

  afterAll(async () => {
    const ids = `{${users.join(',')}}`;
    // No app login deletes evidence (0222, roles.sql): the owner clears it before its requests go.
    if (users.length > 0) {
      await owner`
        UPDATE privacy_requests SET evidence_media_ids = '{}' WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`
        DELETE FROM privacy_evidence WHERE request_id IN (
          SELECT id FROM privacy_requests WHERE user_id = ANY(${ids}::uuid[]))`;
    }
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (users.length > 0) {
            await tx.execute(sql`DELETE FROM legal_holds WHERE scope_id = ANY(${ids}::uuid[])`);
            await tx.execute(sql`DELETE FROM privacy_requests WHERE user_id = ANY(${ids}::uuid[])`);
            await tx.execute(sql`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`);
          }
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
    await owner.end();
    await database.close();
  });

  test('rule 28: asked with evidence, approved by a second holder; the date changes, the request completes, both dates masked in the audit', async () => {
    const member = await addMember();
    const id = await request(member);
    const asked = await ask(id, '1994-02-03');
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    // Nothing changes until the approval.
    expect(await bornOn(member)).toBe(BORN);
    // Review of #736: the new date is personal data. A reader of every approval without
    // privacy.rectify sees it masked, in the change and in the current value; a holder sees both.
    const seenBy = async (who: Who) => {
      const found = (await access.approvals.get(who.adminId, approvalId)) as unknown as {
        payload: { after: Record<string, unknown> };
        current: Record<string, unknown> | null;
      };
      return { after: found.payload.after.birth_date, current: found.current?.birth_date };
    };
    expect(await seenBy(auditor)).toEqual({ after: '[masked]', current: '[masked]' });
    expect(await seenBy(decider)).toEqual({ after: '1994-02-03', current: BORN });
    // The requester cannot approve their own request.
    expect(await approve(approvalId, officer)).toMatchObject({ ok: false });
    expect(await approve(approvalId)).toMatchObject({ ok: true });
    expect(await bornOn(member)).toBe('1994-02-03');
    const done = await requestRow(id);
    expect(done).toMatchObject({ status: 'completed', handled_by: officer.adminId });
    expect(done.notes).toContain(`Birth date rectified under approval ${approvalId}.`);
    const rows = await auditRows(id);
    expect(rows.map((r) => r.action)).toEqual([
      'privacy.request.birth_date_rectify.request',
      'privacy.request.birth_date_rectify',
    ]);
    const text = JSON.stringify(rows);
    expect(text).not.toContain('1994-02-03');
    expect(text).not.toContain(BORN);
  });

  test('ruling D: a date that makes the member under 18 when they signed up is refused (409 minor_at_sign_up); nothing changes', async () => {
    const member = await addMember();
    const id = await request(member);
    // Locked 1 June 2025: born 1 January 2010 makes them 15 that day.
    expect(await problemOf(await ask(id, '2010-01-01'))).toEqual({
      status: 409,
      code: 'minor_at_sign_up',
    });
    // Review of #736: 17 on the lock date but 18 today is still refused; the age is taken on the
    // day the birth date was locked, never today (the result does not move with the clock).
    expect(await problemOf(await ask(id, '2008-01-01'))).toEqual({
      status: 409,
      code: 'minor_at_sign_up',
    });
    // 18 exactly on the lock date is an adult.
    expect((await ask(id, '2007-06-01')).status).toBe(202);
    expect(await bornOn(member)).toBe(BORN);
  });

  test('ruling C and D: a legal hold (pending or live) or an open age check blocks it, also when it appears before approval', async () => {
    const member = await addMember();
    const id = await request(member);
    const [hold] = await owner<{ id: string }[]>`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
      VALUES ('user', ${member}::uuid, 'Synthetic hold on the member', ${officer.adminId}::uuid,
              now() + interval '30 days', 'pending_approval')
      RETURNING id::text AS id`;
    expect(await problemOf(await ask(id, '1994-02-03'))).toEqual({
      status: 409,
      code: 'illegal_state',
    });
    await owner`UPDATE legal_holds SET status = 'released', released_at = now(),
                       released_by = ${officer.adminId}::uuid WHERE id = ${hold!.id}::uuid`;

    // Asked while clear; an age check opened before the approval refuses it then.
    const asked = await ask(id, '1994-02-03');
    expect(asked.status).toBe(202);
    await owner`INSERT INTO age_verification_requests (user_id, status) VALUES (${member}::uuid, 'open')`;
    expect(await approve((await json(asked)).approval_id as string)).toMatchObject({ ok: false });
    expect(await bornOn(member)).toBe(BORN);
    expect((await requestRow(id)).status).toBe('open');
    expect(await problemOf(await ask(id, '1994-02-03'))).toEqual({
      status: 409,
      code: 'illegal_state',
    });
  });

  test('the request must be a live rectify of the birth date, with identity (rule 22) and evidence (ruling B); the date plausible and new', async () => {
    const member = await addMember();
    const refusals: [string, string][] = [
      [await request(member, { kind: 'access' }), '1994-02-03'],
      [await request(member, { field: 'first_name' }), '1994-02-03'],
      [await request(member, { status: 'completed' }), '1994-02-03'],
      [await request(member, { identity: false }), '1994-02-03'],
      [await request(member, { evidence: false }), '1994-02-03'],
      [await request(member), BORN],
      [await request(member), '1899-12-31'],
      [await request(member), '2999-01-01'],
    ];
    for (const [id, date] of refusals) {
      expect({ date, ...(await problemOf(await ask(id, date))) }).toEqual({
        date,
        status: 409,
        code: 'illegal_state',
      });
    }
    expect((await ask(crypto.randomUUID(), '1994-02-03')).status).toBe(404);
    expect(await bornOn(member)).toBe(BORN);
  });

  test('ruling A: privacy.rectify is required (403), with a reason and a valid date (422)', async () => {
    const member = await addMember();
    const id = await request(member);
    expect((await ask(id, '1994-02-03', bare)).status).toBe(403);
    expect(
      (
        await call(officer, 'POST', `/privacy/requests/${id}/rectify-birth-date`, {
          birth_date: '1994-02-03',
        })
      ).status,
    ).toBe(422);
    expect((await ask(id, '03/02/1994')).status).toBe(422);
    expect(await bornOn(member)).toBe(BORN);
  });
});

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
import {
  createAdminDeletionReads,
  createAdminLegalHoldReads,
  registerLegalHoldExecutors,
  registerPrivacyExecutors,
} from './index';

// MOD-16-API-05a on PostgreSQL (P-0702, TRX-480): A36 legal holds through the app on the admin
// login, with MOD-01's approval engine. Plan rules 19, 20 and 27, and the coordinator's rulings of
// 20 Dec 2026, each named in a test title. Every member, role and hold is made here and removed
// afterwards; no seeded row or setting is changed.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && ownerUrl);
const DAY = 86_400_000;
const REASON = 'Preserve for a synthetic legal matter';
const NOTE = 'The synthetic matter is closed now';

describe.skipIf(!ready)('A36 legal holds on PostgreSQL (MOD-16-API-05a)', () => {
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
  let requester: Who;
  let decider: Who;
  let eraser: Who;
  let bare: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${name}_${letters}`,
          name: `Test ${name}`,
          description: 'legal hold test role',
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
          email: `holds.${label}.${run}@1minit.com`,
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
    // `users.erase` asks for a fresh step-up ([SQL] seed): the session has one.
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

  const addMember = async () => {
    const [row] = (await database.db.execute(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`holds.${run}.${users.length}@example.test`}, 'Ada', 'active', 10)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    users.push(row!.id);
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
  const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
  const place = (scopeId: string, who = requester, overrides: Record<string, unknown> = {}) =>
    call(who, 'POST', '/privacy/legal-holds', {
      scope_kind: 'user',
      scope_id: scopeId,
      reason: REASON,
      reference: 'SYN-001',
      review_at: inDays(30),
      ...overrides,
    });
  const release = (holdId: string, who = requester) =>
    call(who, 'PATCH', `/privacy/legal-holds/${holdId}`, { release: { note: NOTE } });
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'holds-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });
  const approve = (approvalId: string, who = decider) =>
    access.approvals.approve(actor(who), approvalId, null);
  const holdOf = async (userId: string) =>
    (
      await database.db.execute(sql`
        SELECT id::text AS id, status, approval_id::text AS approval_id,
               released_by::text AS released_by, release_note, has_legal_hold('user', scope_id) AS held
          FROM legal_holds WHERE scope_kind = 'user' AND scope_id = ${userId}::uuid
         ORDER BY placed_at DESC, id DESC LIMIT 1`)
    ).map((row) => ({ ...row }))[0] as
      | {
          id: string;
          status: string;
          approval_id: string;
          released_by: string | null;
          release_note: string | null;
          held: boolean;
        }
      | undefined;
  const audits = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(asc(adminAuditLog.id))
    ).map((row) => row.action);

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerLegalHoldExecutors(access.approvalRegistry);
    // "Erase now" is asked here only to be refused at request time: its sessions are never touched.
    const off = () => Promise.reject(new Error('not used by these tests'));
    registerPrivacyExecutors(access.approvalRegistry, { deny: off, revoke: off });
    const holds = await role('holds', ['privacy.legal_holds']);
    requester = await makeAdmin('requester', holds);
    decider = await makeAdmin(
      'decider',
      await role('decider', ['approvals.decide', 'privacy.legal_holds']),
    );
    eraser = await makeAdmin('eraser', await role('eraser', ['users.erase']));
    bare = await makeAdmin('bare', await role('reader', ['users.read']));
    const base = testAppDeps();
    adminApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        privacyLegalHolds: createAdminLegalHoldReads(database),
        privacyDeletions: createAdminDeletionReads(database),
      },
    });
  });

  afterAll(async () => {
    const ids = `{${users.join(',')}}`;
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (users.length > 0) {
            await tx.execute(sql`DELETE FROM legal_holds WHERE scope_id = ANY(${ids}::uuid[])`);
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

  test('rules 19 and 27: placed pending at once and protecting; the requester cannot approve; a second admin makes it live; released on approval; each audit row written', async () => {
    const member = await addMember();
    const asked = await place(member);
    expect(asked.status).toBe(202);
    const placing = (await json(asked)).approval_id as string;
    // Pending, and already protecting (has_legal_hold counts a pending hold).
    const pending = await holdOf(member);
    expect(pending).toMatchObject({ status: 'pending_approval', approval_id: placing, held: true });

    expect(await approve(placing, requester)).toMatchObject({ ok: false });
    expect(await approve(placing)).toMatchObject({ ok: true });
    expect(await holdOf(member)).toMatchObject({ status: 'live', held: true });
    expect(await audits(pending!.id)).toEqual([
      'privacy.legal_hold.place.request',
      'privacy.legal_hold.place',
    ]);

    // Listed and read, without the member's data.
    const listed = await json(
      await call(requester, 'GET', `/privacy/legal-holds?scope_id=${member}`),
    );
    expect(listed.items).toEqual([
      expect.objectContaining({
        id: pending!.id,
        scope_kind: 'user',
        scope_id: member,
        status: 'live',
        approval_expired: false,
        reason: REASON,
        reference: 'SYN-001',
        requested_by: requester.adminId,
      }),
    ]);
    const one = await json(await call(requester, 'GET', `/privacy/legal-holds/${pending!.id}`));
    expect(one).toMatchObject({ id: pending!.id, public_ref: expect.stringMatching(/^LH-\d+$/) });

    const releasing = await release(pending!.id);
    expect(releasing.status).toBe(202);
    // Still protecting until the release is approved.
    expect(await holdOf(member)).toMatchObject({ status: 'live', held: true });
    expect(await approve((await json(releasing)).approval_id as string)).toMatchObject({
      ok: true,
    });
    expect(await holdOf(member)).toMatchObject({
      status: 'released',
      released_by: requester.adminId,
      release_note: NOTE,
      held: false,
    });
    expect(await audits(pending!.id)).toEqual([
      'privacy.legal_hold.place.request',
      'privacy.legal_hold.place',
      'privacy.legal_hold.release.request',
      'privacy.legal_hold.release',
    ]);
    // A released hold cannot be released again.
    expect((await release(pending!.id)).status).toBe(409);
  });

  test('P-1322 (GAP-MOD16-52): a live hold’s review date changes through approval, only to a future date; the placing approval stays; audited', async () => {
    const member = await addMember();
    const reviewDate = (holdId: string, review_at: string, who = requester) =>
      call(who, 'POST', `/privacy/legal-holds/${holdId}/review-date`, {
        review_at,
        reason: REASON,
      });
    const asked = await place(member);
    const placing = (await json(asked)).approval_id as string;
    const hold = (await holdOf(member))!;

    // Not while the placement waits for a decision (409), not to a past date (422), no such hold (404).
    expect((await reviewDate(hold.id, inDays(60))).status).toBe(409);
    expect(await approve(placing)).toMatchObject({ ok: true });
    const past = await reviewDate(hold.id, inDays(-1));
    expect(past.status).toBe(422);
    expect((await json(past)).errors).toEqual([expect.objectContaining({ path: 'review_at' })]);
    expect((await reviewDate(crypto.randomUUID(), inDays(60))).status).toBe(404);

    const reviewAt = async () =>
      (
        (await database.db.execute(sql`
          SELECT review_at, approval_id::text AS approval_id FROM legal_holds
           WHERE id = ${hold.id}::uuid`)) as unknown as {
          review_at: string | Date;
          approval_id: string;
        }[]
      )[0]!;
    const before = await reviewAt();
    const next = inDays(90);
    const asking = await reviewDate(hold.id, next);
    expect(asking.status).toBe(202);
    const changing = (await json(asking)).approval_id as string;
    // Unchanged until approved; the requester cannot approve their own request.
    expect(new Date((await reviewAt()).review_at).toISOString()).toBe(
      new Date(before.review_at).toISOString(),
    );
    expect(await approve(changing, requester)).toMatchObject({ ok: false });
    expect(await approve(changing)).toMatchObject({ ok: true });
    const after = await reviewAt();
    expect(new Date(after.review_at).toISOString()).toBe(next);
    // The hold keeps its placing approval (coordinator, 30 Dec 2026); the change's is audited.
    expect(after.approval_id).toBe(placing);
    expect(await audits(hold.id)).toEqual([
      'privacy.legal_hold.place.request',
      'privacy.legal_hold.place',
      'privacy.legal_hold.review_update.request',
      'privacy.legal_hold.review_update',
    ]);
    const [row] = (await database.db.execute(sql`
      SELECT before, after FROM admin_audit_log
       WHERE target_type = 'legal_holds' AND target_id = ${hold.id}
         AND action = 'privacy.legal_hold.review_update'`)) as unknown as {
      before: { review_at: string };
      after: { review_at: string };
    }[];
    expect(row!.before.review_at).toBe(new Date(before.review_at).toISOString());
    expect(row!.after.review_at).toBe(next);

    // A released hold has no review date to change.
    const releasing = await release(hold.id);
    expect(await approve((await json(releasing)).approval_id as string)).toMatchObject({
      ok: true,
    });
    expect((await reviewDate(hold.id, inDays(120))).status).toBe(409);
  });

  test('GAP-MOD16-51 (0211): a rejected placement frees its subject for a new hold', async () => {
    const member = await addMember();
    const placing = (await json(await place(member))).approval_id as string;
    expect(
      await access.approvals.reject(actor(decider), placing, 'Not enough grounds for the test'),
    ).toMatchObject({ ok: true });
    expect(await holdOf(member)).toMatchObject({ status: 'rejected', held: false });
    const again = await place(member);
    expect(again.status).toBe(202);
    expect(await holdOf(member)).toMatchObject({ status: 'pending_approval', held: true });
  });

  test('refusals: one hold per subject, a missing subject, a past review date, a short reason, no permission', async () => {
    const member = await addMember();
    expect((await place(member)).status).toBe(202);
    const twice = await place(member);
    expect(twice.status).toBe(409);
    expect(await json(twice)).toMatchObject({ reason: 'illegal_state' });
    expect((await place(crypto.randomUUID())).status).toBe(409);
    const past = await place(await addMember(), requester, { review_at: inDays(-1) });
    expect(past.status).toBe(422);
    expect((await place(await addMember(), requester, { reason: 'abc' })).status).toBe(422);
    expect((await place(await addMember(), requester, { scope_kind: 'planet' })).status).toBe(422);
    expect((await place(await addMember(), bare)).status).toBe(403);
    expect((await call(bare, 'GET', '/privacy/legal-holds')).status).toBe(403);
    expect(
      (await call(requester, 'GET', `/privacy/legal-holds/${crypto.randomUUID()}`)).status,
    ).toBe(404);
    expect((await release(crypto.randomUUID())).status).toBe(404);
  });

  test('P-1325 (TRX-1099): a hold may name a security incident, which it then protects; a missing incident is refused', async () => {
    const [incident] = await owner<{ id: string }[]>`
      INSERT INTO security_incidents (title, severity, category, status, contained_at, resolved_at)
      VALUES ('Synthetic incident for a hold', 3, 'other', 'resolved', now() - interval '8 years',
              now() - interval '8 years')
      RETURNING id::text AS id`;
    // The suite's clean-up removes every hold on its subjects; the incident is one of them.
    users.push(incident!.id);
    try {
      const asked = await place(incident!.id, requester, { scope_kind: 'security_incident' });
      expect(asked.status).toBe(202);
      expect(await approve((await json(asked)).approval_id as string)).toMatchObject({ ok: true });
      const [held] = await owner<{ held: boolean }[]>`
        SELECT has_legal_hold('security_incident', ${incident!.id}::uuid) AS held`;
      expect(held!.held).toBe(true);
      const missing = await place(crypto.randomUUID(), requester, {
        scope_kind: 'security_incident',
      });
      expect(missing.status).toBe(409);
    } finally {
      await owner`DELETE FROM legal_holds WHERE scope_id = ${incident!.id}::uuid`;
      await owner`DELETE FROM security_incidents WHERE id = ${incident!.id}::uuid`;
    }
  });

  test('P-1058: a hold may name a job application; a missing application is refused', async () => {
    const run = crypto.randomUUID().slice(0, 8);
    const [made] = await owner.begin(async (tx) => {
      // The careers job's own content triggers are not the subject here.
      await tx`SET LOCAL session_replication_role = replica`;
      const [job] = await tx<{ id: string }[]>`
        INSERT INTO careers_jobs (slug, title, team, location, employment_type, description_md,
                                  status, archived_at, closes_at)
        VALUES (${`p1058-job-${run}`}, 'Synthetic role', 'Ops', 'Lagos', 'full_time', 'Body',
                'archived', now(), now())
        RETURNING id::text AS id`;
      const [application] = await tx<{ id: string }[]>`
        INSERT INTO job_applications (job_id, full_name, email, consent_at)
        VALUES (${job!.id}::uuid, 'Synthetic Applicant', ${`p1058-${run}@example.invalid`}, now())
        RETURNING id::text AS id`;
      return [{ job: job!.id, application: application!.id }];
    });
    // The suite's clean-up removes every hold on its subjects; the application is one of them.
    users.push(made!.application);
    try {
      expect(
        (await place(made!.application, requester, { scope_kind: 'job_application' })).status,
      ).toBe(202);
      const missing = await place(crypto.randomUUID(), requester, {
        scope_kind: 'job_application',
      });
      expect(missing.status).toBe(409);
    } finally {
      await owner.begin(async (tx) => {
        await tx`DELETE FROM legal_holds WHERE scope_id = ${made!.application}::uuid`;
        await tx`DELETE FROM job_applications WHERE id = ${made!.application}::uuid`;
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM careers_jobs WHERE id = ${made!.job}::uuid`;
      });
    }
  });

  test('ruling 2: an expired placement keeps protecting, is listed as expired, and can be released only once expired', async () => {
    const member = await addMember();
    const placing = (await json(await place(member))).approval_id as string;
    const hold = await holdOf(member);
    // Its placement still waits for a decision: a release is refused.
    expect((await release(hold!.id)).status).toBe(409);

    await owner`UPDATE admin_approvals SET expires_at = requested_at + interval '1 millisecond'
                 WHERE id = ${placing}::uuid`;
    expect(await holdOf(member)).toMatchObject({ status: 'pending_approval', held: true });
    const listed = await json(
      await call(requester, 'GET', `/privacy/legal-holds?scope_id=${member}`),
    );
    expect(listed.items).toEqual([
      expect.objectContaining({ status: 'pending_approval', approval_expired: true }),
    ]);

    const releasing = await release(hold!.id);
    expect(releasing.status).toBe(202);
    expect(await approve((await json(releasing)).approval_id as string)).toMatchObject({
      ok: true,
    });
    expect(await holdOf(member)).toMatchObject({ status: 'released', held: false });
    expect(await audits(hold!.id)).toEqual([
      'privacy.legal_hold.place.request',
      'privacy.legal_hold.release.request',
      'privacy.legal_hold.release',
    ]);
  });

  test('rule 20: "Erase now" is refused while a placed hold covers the member', async () => {
    const member = await addMember();
    expect((await place(member)).status).toBe(202);
    const refused = await call(eraser, 'POST', `/privacy/deletions/${member}/erase-now`, {
      reason: 'Erasure asked for the synthetic test',
    });
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({ reason: 'illegal_state' });
  });
});

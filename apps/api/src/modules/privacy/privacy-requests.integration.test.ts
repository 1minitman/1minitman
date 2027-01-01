import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, withMemberTx, type Database } from '@1minitman/db';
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
import { createAdminPrivacyRequestStore } from './index';

// MOD-16-API-05b on PostgreSQL (P-0703, TRX-481): the A36 privacy request register through the app
// on the admin login. Plan rules 21, 22, 29 and 30, GAP-MOD16-31 and GAP-MOD16-39, and the
// coordinator's rulings (a)–(d) of 20 Dec 2026, each named in a test title. Every member, request,
// role and notice is made here and removed afterwards; no seeded row or setting is changed.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
const ready = Boolean(adminUrl && memberUrl);
const DAY = 86_400_000;
const REASON = 'Logged from the privacy mailbox for the test';
const NOTE = 'Handled and answered for the synthetic test';

describe.skipIf(!ready)('A36 privacy request register on PostgreSQL (MOD-16-API-05b)', () => {
  let database: Database;
  let memberDb: Database;
  /** Session ids the store put on the deny list (the token service's port, recorded). */
  const denied: string[] = [];
  const committedWhenDenied: boolean[] = [];
  let access: AdminAccess;
  let adminApp: ReturnType<typeof createApp>;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const users: string[] = [];
  const admins: string[] = [];
  const roleIds: string[] = [];
  const requests: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let officer: Who;
  let piiOfficer: Who;
  let piiOnly: Who;
  let bare: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${name}_${letters}`,
          name: `Test ${name}`,
          description: 'privacy register test role',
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
          email: `requests.${label}.${run}@1minit.com`,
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
    // `privacy.requests` asks for a fresh step-up ([SQL] seed): the session has one.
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

  const addMember = async (status = 'active') => {
    const [row] = (await database.db.execute(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`requests.${run}.${users.length}@example.test`}, 'Ada', ${status}::account_status_t, 10)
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
  const create = async (body: Record<string, unknown>, who = officer) => {
    const res = await call(who, 'POST', '/privacy/requests', {
      source: 'email',
      reason: REASON,
      ...body,
    });
    const value = await json(res);
    if (typeof value.id === 'string') requests.push(value.id);
    return { res, value };
  };
  const audits = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(asc(adminAuditLog.id))
    ).map((row) => row.action);
  const notices = async (requestId: string) =>
    (
      (await database.db.execute(sql`
        SELECT admin_id::text AS admin_id FROM admin_notifications
         WHERE dedupe_key = ${`privacy.request_created:${requestId}`}
           AND admin_id = ANY (${`{${admins.join(',')}}`}::uuid[])
         ORDER BY admin_id`)) as unknown as { admin_id: string }[]
    ).map((r) => r.admin_id);

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    memberDb = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 2 });
    access = createAdminAccess({ appEnv: 'local', database });
    officer = await makeAdmin('officer', await role('dpo', ['privacy.requests']));
    piiOfficer = await makeAdmin(
      'pii',
      await role('dpo_pii', ['privacy.requests', 'users.pii.read']),
    );
    bare = await makeAdmin('bare', await role('reader', ['users.read']));
    piiOnly = await makeAdmin('piionly', await role('pii_only', ['users.pii.read']));
    const base = testAppDeps();
    adminApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        // No member here has a session: the session step ends none and never calls these.
        privacyRequests: createAdminPrivacyRequestStore(database, {
          sessions: {
            deny: async (ids) => {
              denied.push(...ids);
              // P-1399: asked from another connection, the revoke is already committed.
              const rows = (await database.db.execute(sql`
                SELECT count(*)::int AS n FROM sessions
                 WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[]) AND revoked_at IS NOT NULL`)) as unknown as {
                n: number;
              }[];
              committedWhenDenied.push(rows[0]!.n === ids.length);
            },
            // As the token service revokes: in the caller's transaction, with the reason.
            revoke: async (tx, input) => {
              await tx.execute(sql`
                UPDATE sessions SET revoked_at = now(), revoke_reason = ${input.reason}
                 WHERE id = ANY (${`{${input.sessionIds.join(',')}}`}::uuid[])`);
              return input.sessionIds;
            },
          },
        }),
      },
    });
  });

  afterAll(async () => {
    const ids = `{${users.join(',')}}`;
    const reqs = `{${requests.join(',')}}`;
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(
            sql`DELETE FROM admin_notifications WHERE admin_id = ANY(${`{${admins.join(',')}}`}::uuid[])`,
          );
          if (requests.length > 0) {
            await tx.execute(
              sql`DELETE FROM data_export_requests WHERE privacy_request_id = ANY(${reqs}::uuid[])`,
            );
            await tx.execute(sql`DELETE FROM privacy_requests WHERE id = ANY(${reqs}::uuid[])`);
          }
          if (users.length > 0) {
            await tx.execute(sql`DELETE FROM privacy_requests WHERE user_id = ANY(${ids}::uuid[])`);
            await tx.execute(sql`DELETE FROM notifications WHERE user_id = ANY(${ids}::uuid[])`);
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
    await database.close();
    await memberDb.close();
  });

  test('rules 21 and 29: a logged request gets its PR ref and SLA due date; the address is masked for everyone; audited', async () => {
    const { res, value } = await create({
      kind: 'access',
      contact_email: 'someone.synthetic@example.test',
    });
    expect(res.status).toBe(201);
    expect(value).toMatchObject({
      public_ref: expect.stringMatching(/^PR-\d+$/),
      status: 'open',
      source: 'email',
      kind: 'access',
      contact_email_masked: true,
    });
    expect(value.contact_email).not.toBe('someone.synthetic@example.test');
    const days =
      (Date.parse(value.due_at as string) - Date.parse(value.created_at as string)) / DAY;
    expect(Math.round(days)).toBe(30);
    // Masked for everyone, a holder of users.pii.read included (the reveal is audited, GAP-MOD16-55).
    const asPii = await json(
      await call(piiOfficer, 'GET', `/privacy/requests/${value.id as string}`),
    );
    expect(asPii).toMatchObject({ contact_email_masked: true });
    expect(asPii.contact_email).not.toBe('someone.synthetic@example.test');
    expect(await audits(value.id as string)).toEqual(['privacy.request.create']);
    // A DPO-logged request notifies no one (GAP-MOD16-31: app and web form only).
    expect(await notices(value.id as string)).toEqual([]);
  });

  test('rule 22 and GAP-MOD16-39: completion waits for identity; recording it releases the request’s held exports', async () => {
    const member = await addMember();
    const { value } = await create({ kind: 'export', user_id: member });
    const id = value.id as string;
    await database.db.execute(sql`
      INSERT INTO data_export_requests (user_id, status, privacy_request_id)
      VALUES (${member}::uuid, 'held', ${id}::uuid)`);
    const early = await call(officer, 'POST', `/privacy/requests/${id}/complete`, { note: NOTE });
    expect(early.status).toBe(409);

    const patched = await call(officer, 'PATCH', `/privacy/requests/${id}`, {
      status: 'in_progress',
      identity_verified: true,
      reason: REASON,
    });
    expect(patched.status).toBe(200);
    expect(await json(patched)).toMatchObject({
      status: 'in_progress',
      handled_by: officer.adminId,
    });
    const [exported] = (await database.db.execute(sql`
      SELECT status::text AS status FROM data_export_requests WHERE privacy_request_id = ${id}::uuid`)) as unknown as {
      status: string;
    }[];
    expect(exported!.status).toBe('requested');

    const done = await call(officer, 'POST', `/privacy/requests/${id}/complete`, { note: NOTE });
    expect(done.status).toBe(200);
    expect(await json(done)).toMatchObject({ status: 'completed', notes: NOTE });
    expect(await audits(id)).toEqual([
      'privacy.request.create',
      'privacy.request.update',
      'privacy.request.complete',
    ]);
    // Closed: no more changes.
    expect(
      (await call(officer, 'PATCH', `/privacy/requests/${id}`, { notes: 'x', reason: REASON }))
        .status,
    ).toBe(409);
  });

  test('rule 30, ruling (b): completing erase_account schedules the deletion; a second request links to it', async () => {
    const member = await addMember('suspended');
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${member}::uuid, ${`Pr${letters}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    const [live] = (await database.db.execute(sql`
      INSERT INTO sessions (user_id, auth_method, absolute_expires_at, client_kind)
      VALUES (${member}::uuid, 'password', now() + interval '30 days', 'app')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    const first = (await create({ kind: 'erase_account', user_id: member })).value.id as string;
    await call(officer, 'PATCH', `/privacy/requests/${first}`, {
      identity_verified: true,
      reason: REASON,
    });
    const done = await json(
      await call(officer, 'POST', `/privacy/requests/${first}/complete`, { note: NOTE }),
    );
    expect(done.deletion_id).toEqual(expect.any(String));
    const [deletion] = (await database.db.execute(sql`
      SELECT source, status::text AS status, previous_status::text AS previous,
             round(extract(epoch FROM scheduled_for - requested_at) / 86400)::int AS days
        FROM account_deletions WHERE id = ${done.deletion_id as string}::uuid`)) as unknown as Record<
      string,
      unknown
    >[];
    expect({ ...deletion }).toEqual({
      source: 'privacy_request',
      status: 'scheduled',
      previous: 'suspended',
      days: 14,
    });
    const [account] = (await database.db.execute(sql`
      SELECT status::text AS status FROM users WHERE id = ${member}::uuid`)) as unknown as {
      status: string;
    }[];
    expect(account!.status).toBe('deletion_pending');
    // Rule 14 as the member path: the profile hidden for the deletion, every session revoked and
    // deny-listed, N20 queued once (one notice, whatever its channels).
    const [profile] = (await database.db.execute(sql`
      SELECT is_hidden, hidden_reason FROM profiles WHERE user_id = ${member}::uuid`)) as unknown as Record<
      string,
      unknown
    >[];
    expect({ ...profile }).toEqual({ is_hidden: true, hidden_reason: 'deletion_pending' });
    const [session] = (await database.db.execute(sql`
      SELECT revoked_at IS NOT NULL AS revoked, revoke_reason FROM sessions WHERE id = ${live!.id}::uuid`)) as unknown as Record<
      string,
      unknown
    >[];
    expect({ ...session }).toEqual({ revoked: true, revoke_reason: 'deletion' });
    expect(denied).toContain(live!.id);
    // P-1399 (TRX-1174): deny-listed after the commit, never inside the transaction.
    expect(committedWhenDenied.length).toBeGreaterThan(0);
    expect(committedWhenDenied.every(Boolean)).toBe(true);
    const n20 = async () =>
      new Set(
        (
          (await database.db.execute(sql`
            SELECT dedupe_key FROM notifications
             WHERE user_id = ${member}::uuid AND template_code = 'N20'`)) as unknown as {
            dedupe_key: string;
          }[]
        ).map((r) => r.dedupe_key.slice(0, r.dedupe_key.lastIndexOf(':'))),
      ).size;
    expect(await n20()).toBe(1);

    const second = (await create({ kind: 'erase_account', user_id: member })).value.id as string;
    await call(officer, 'PATCH', `/privacy/requests/${second}`, {
      identity_verified: true,
      reason: REASON,
    });
    const linked = await json(
      await call(officer, 'POST', `/privacy/requests/${second}/complete`, { note: NOTE }),
    );
    expect(linked.deletion_id).toBe(done.deletion_id);
    const [count] = (await database.db.execute(sql`
      SELECT count(*)::int AS n FROM account_deletions WHERE user_id = ${member}::uuid`)) as unknown as {
      n: number;
    }[];
    expect(count!.n).toBe(1);
    expect(await n20()).toBe(1);

    // A member's own insert can never name a deletion: roles.sql grants the member login INSERT
    // on (user_id, kind, field, due_at, source) only, so naming deletion_id is refused (42501)
    // before 0212's policy clause (deletion_id IS NULL, defence in depth) is reached.
    const insert = (withDeletion: boolean) =>
      withMemberTx(memberDb, member, (tx) =>
        tx.execute(
          withDeletion
            ? sql`INSERT INTO privacy_requests (user_id, kind, field, due_at, source, deletion_id)
                  VALUES (${member}::uuid, 'erase_sensitive', 'faith', now() + interval '30 days',
                          'app', ${done.deletion_id as string}::uuid)`
            : sql`INSERT INTO privacy_requests (user_id, kind, field, due_at, source)
                  VALUES (${member}::uuid, 'erase_sensitive', 'faith', now() + interval '30 days', 'app')`,
        ),
      );
    const refused = await insert(true).then(
      () => 'ok',
      (error: unknown) =>
        String(
          (error as { code?: string; cause?: { code?: string } }).cause?.code ??
            (error as { code?: string }).code,
        ),
    );
    expect(refused).toBe('42501');
    expect(await insert(false).then(() => 'ok')).toBe('ok');
  });

  test('GAP-MOD16-62: an account under a live ban keeps its face fingerprint when erase_account schedules it; one whose ban is lifted does not', async () => {
    const schedule = async (status: string, ban: 'live' | 'lifted') => {
      const member = await addMember(status);
      await database.db.execute(sql`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, lifted_at)
        VALUES (${member}::uuid, 'banned', 'moderator', 'harassment',
                ${ban === 'lifted' ? sql`now()` : sql`NULL`})`);
      const id = (await create({ kind: 'erase_account', user_id: member })).value.id as string;
      await call(officer, 'PATCH', `/privacy/requests/${id}`, {
        identity_verified: true,
        reason: REASON,
      });
      const done = await json(
        await call(officer, 'POST', `/privacy/requests/${id}/complete`, { note: NOTE }),
      );
      const [row] = (await database.db.execute(sql`
        SELECT keep_face_fingerprint AS keep, previous_status::text AS previous
          FROM account_deletions WHERE id = ${done.deletion_id as string}::uuid`)) as unknown as {
        keep: boolean;
        previous: string;
      }[];
      return row;
    };
    expect(await schedule('banned', 'live')).toEqual({ keep: true, previous: 'banned' });
    expect(await schedule('active', 'lifted')).toEqual({ keep: false, previous: 'active' });
  });

  test('rule 30: an account still onboarding, already erased, or pending with no scheduled row is not scheduled (409)', async () => {
    const cases = [
      await addMember('onboarding'),
      await addMember('deleted'),
      await addMember('active'),
    ];
    await database.db.execute(
      sql`UPDATE users SET deleted_at = now() WHERE id = ${cases[1]!}::uuid`,
    );
    await database.db.execute(sql`
      UPDATE users SET status = 'deletion_pending', deletion_scheduled_for = now() + interval '14 days'
       WHERE id = ${cases[2]!}::uuid`);
    for (const member of cases) {
      const id = (await create({ kind: 'erase_account', user_id: member })).value.id as string;
      if (!id) continue;
      await call(officer, 'PATCH', `/privacy/requests/${id}`, {
        identity_verified: true,
        reason: REASON,
      });
      const res = await call(officer, 'POST', `/privacy/requests/${id}/complete`, { note: NOTE });
      expect(res.status).toBe(409);
      const [row] = (await database.db.execute(sql`
        SELECT count(*)::int AS n FROM account_deletions WHERE user_id = ${member}::uuid`)) as unknown as {
        n: number;
      }[];
      expect(row!.n).toBe(0);
    }
  });

  test('ruling (c): erase_sensitive cannot be completed or rejected here; GAP-MOD16-31: an app request notifies the officers once', async () => {
    const member = await addMember();
    const [row] = (await database.db.execute(sql`
      INSERT INTO privacy_requests (user_id, kind, field, due_at, source)
      VALUES (${member}::uuid, 'erase_sensitive', 'faith', now() + interval '30 days', 'app')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    const id = row!.id;
    requests.push(id);
    expect(
      (await call(officer, 'POST', `/privacy/requests/${id}/complete`, { note: NOTE })).status,
    ).toBe(409);
    expect(
      (await call(officer, 'POST', `/privacy/requests/${id}/reject`, { reason: REASON })).status,
    ).toBe(409);
    expect(await notices(id)).toEqual([officer.adminId, piiOfficer.adminId].sort());
  });

  test('rule 21: a rejection stores its reason; filters, refusals and permission', async () => {
    const { value } = await create({
      kind: 'object',
      contact_email: 'other.synthetic@example.test',
    });
    const id = value.id as string;
    const rejected = await call(officer, 'POST', `/privacy/requests/${id}/reject`, {
      reason: REASON,
    });
    expect(rejected.status).toBe(200);
    expect(await json(rejected)).toMatchObject({ status: 'rejected', rejection_reason: REASON });
    expect(await audits(id)).toEqual(['privacy.request.create', 'privacy.request.reject']);

    const late = (await create({ kind: 'access', contact_email: 'late.synthetic@example.test' }))
      .value.id as string;
    await database.db.execute(
      sql`UPDATE privacy_requests SET due_at = now() - interval '1 day' WHERE id = ${late}::uuid`,
    );
    const overdue = await json(
      await call(officer, 'GET', '/privacy/requests?overdue=true&limit=100'),
    );
    const ids = (overdue.items as { id: string }[]).map((r) => r.id);
    expect(ids).toContain(late);
    expect(ids).not.toContain(id);

    expect((await create({ kind: 'access' })).res.status).toBe(422);
    expect((await create({ kind: 'access', user_id: crypto.randomUUID() })).res.status).toBe(422);
    expect((await call(officer, 'GET', `/privacy/requests/${crypto.randomUUID()}`)).status).toBe(
      404,
    );
    expect((await call(bare, 'GET', '/privacy/requests')).status).toBe(403);
  });

  test('rule 21: Complete without a note and Reject without a reason are 422, and the request is left as it was', async () => {
    const { value } = await create({
      kind: 'object',
      contact_email: 'refused.synthetic@example.test',
    });
    const id = value.id as string;
    const before = await json(await call(officer, 'GET', `/privacy/requests/${id}`));
    for (const [action, body] of [
      ['complete', {}],
      ['complete', { note: '' }],
      ['complete', { note: 'ok' }],
      ['reject', {}],
      ['reject', { reason: '' }],
      ['reject', { reason: 'no' }],
    ] as const) {
      const res = await call(officer, 'POST', `/privacy/requests/${id}/${action}`, body);
      expect([action, res.status]).toEqual([action, 422]);
    }
    const after = await json(await call(officer, 'GET', `/privacy/requests/${id}`));
    expect(after.status).toBe(before.status);
    expect(after.rejection_reason ?? null).toBeNull();
    expect(await audits(id)).toEqual(['privacy.request.create']);
  });

  test('P-0758 (GAP-MOD16-45): a withdrawal closes a live request with the reason in its notes; unbuilt exports go, a building one refuses', async () => {
    const member = await addMember();
    const exportsOf = async (requestId: string) =>
      (
        (await database.db.execute(sql`
          SELECT status::text AS status FROM data_export_requests
           WHERE privacy_request_id = ${requestId}::uuid ORDER BY status`)) as unknown as {
          status: string;
        }[]
      ).map((r) => r.status);
    let day = 0;
    const addExport = (requestId: string, status: string) =>
      database.db.execute(sql`
        INSERT INTO data_export_requests (user_id, status, privacy_request_id, requested_on)
        VALUES (${member}::uuid, ${status}::export_status_t, ${requestId}::uuid,
                (now() AT TIME ZONE 'UTC')::date - ${(day += 1)}::int)`);

    // Open: withdrawn, the reason kept after the earlier notes, its requested and held exports gone.
    const { value } = await create({ kind: 'export', user_id: member, notes: 'Asked by e-mail' });
    const id = value.id as string;
    await addExport(id, 'held');
    const withdrawn = await call(officer, 'POST', `/privacy/requests/${id}/withdraw`, {
      reason: REASON,
    });
    expect(withdrawn.status).toBe(200);
    expect(await json(withdrawn)).toMatchObject({
      status: 'withdrawn',
      handled_by: officer.adminId,
      notes: `Asked by e-mail\nWithdrawn by the requester: ${REASON}`,
      completed_at: expect.any(String),
    });
    expect(await exportsOf(id)).toEqual([]);
    expect(await audits(id)).toEqual(['privacy.request.create', 'privacy.request.withdraw']);
    // Closed like a completed one: no second withdrawal, no completion, no rejection, no edit.
    for (const [path, body] of [
      ['withdraw', { reason: REASON }],
      ['complete', { note: NOTE }],
      ['reject', { reason: REASON }],
    ] as const) {
      expect((await call(officer, 'POST', `/privacy/requests/${id}/${path}`, body)).status).toBe(
        409,
      );
    }
    // The list filters on the new status.
    const listed = await json(
      await call(officer, 'GET', '/privacy/requests?status=withdrawn&limit=100'),
    );
    expect((listed.items as { id: string }[]).map((r) => r.id)).toContain(id);

    // In progress: an export being built refuses and changes nothing; once ready, it stays.
    const second = (await create({ kind: 'export', user_id: member })).value.id as string;
    await call(officer, 'PATCH', `/privacy/requests/${second}`, {
      status: 'in_progress',
      reason: REASON,
    });
    await addExport(second, 'building');
    expect(
      (await call(officer, 'POST', `/privacy/requests/${second}/withdraw`, { reason: REASON }))
        .status,
    ).toBe(409);
    expect(await exportsOf(second)).toEqual(['building']);
    await database.db.execute(sql`
      UPDATE data_export_requests
         SET status = 'ready', ready_at = now(), storage_key = ${`exports/synthetic/${second}.zip`},
             link_expires_at = now() + interval '1 day'
       WHERE privacy_request_id = ${second}::uuid`);
    await addExport(second, 'requested');
    const later = await call(officer, 'POST', `/privacy/requests/${second}/withdraw`, {
      reason: REASON,
    });
    expect(later.status).toBe(200);
    expect(await json(later)).toMatchObject({ status: 'withdrawn' });
    expect(await exportsOf(second)).toEqual(['ready']);

    // Rule 10: an erasure opened in the app by a consent withdrawal follows the consent, not the
    // request, so it cannot be withdrawn; one logged from an e-mail can.
    const [app] = (await database.db.execute(sql`
      INSERT INTO privacy_requests (user_id, kind, field, due_at, source)
      VALUES (${member}::uuid, 'erase_sensitive', 'faith', now() + interval '30 days', 'app')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    requests.push(app!.id);
    expect(
      (await call(officer, 'POST', `/privacy/requests/${app!.id}/withdraw`, { reason: REASON }))
        .status,
    ).toBe(409);
    const mailed = (await create({ kind: 'erase_sensitive', user_id: member, field: 'faith' }))
      .value.id as string;
    expect(
      (await call(officer, 'POST', `/privacy/requests/${mailed}/withdraw`, { reason: REASON }))
        .status,
    ).toBe(200);

    // The reason is required (rule 21's reason contract), the request must exist, the permission held.
    const third = (await create({ kind: 'access', user_id: member })).value.id as string;
    expect((await call(officer, 'POST', `/privacy/requests/${third}/withdraw`, {})).status).toBe(
      422,
    );
    expect(
      (
        await call(officer, 'POST', `/privacy/requests/${crypto.randomUUID()}/withdraw`, {
          reason: REASON,
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(bare, 'POST', `/privacy/requests/${third}/withdraw`, { reason: REASON })).status,
    ).toBe(403);
    expect(await audits(third)).toEqual(['privacy.request.create']);
  });

  test('P-0713 (GAP-MOD16-55): the reveal shows the address to a holder of both permissions, no-store and audited; 403 without either; 404 and a denied row for an unknown request', async () => {
    const address = 'reveal.synthetic@example.test';
    const id = (await create({ kind: 'access', contact_email: address })).value.id as string;
    const reveal = (who: Who, target = id) =>
      call(who, 'POST', `/privacy/requests/${target}/reveal`, { reason: REASON });

    const shown = await reveal(piiOfficer);
    expect(shown.status).toBe(200);
    expect(shown.headers.get('cache-control')).toBe('no-store');
    const body = await json(shown);
    expect(body).toMatchObject({ request_id: id, contact_email: address });
    expect(Date.parse(body.reveal_until as string)).toBeGreaterThan(Date.now());
    expect(await audits(id)).toEqual(['privacy.request.create', 'privacy.request.reveal']);
    // The reveal row names the field and never holds the value (review of #696).
    const [row] = (await database.db.execute(sql`
      SELECT before, after, coalesce(before::text, '') || coalesce(after::text, '') AS text
        FROM admin_audit_log
       WHERE target_id = ${id} AND action = 'privacy.request.reveal'`)) as unknown as {
      before: unknown;
      after: unknown;
      text: string;
    }[];
    expect(row!.before).toBeNull();
    expect(row!.after).toEqual({ revealed: ['contact_email'] });
    expect(row!.text).not.toContain(address);

    // privacy.requests alone, or users.pii.read alone, is not enough.
    expect((await reveal(officer)).status).toBe(403);
    expect((await reveal(piiOnly)).status).toBe(403);
    expect(await audits(id)).toEqual(['privacy.request.create', 'privacy.request.reveal']);

    const unknown = crypto.randomUUID();
    expect((await reveal(piiOfficer, unknown)).status).toBe(404);
    expect(await audits(unknown)).toEqual(['privacy.request.reveal.denied']);
    // The register itself still masks it.
    const listed = await json(await call(piiOfficer, 'GET', `/privacy/requests/${id}`));
    expect(listed).toMatchObject({ contact_email_masked: true });
  });
});

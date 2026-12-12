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
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import {
  createAdminAccess,
  onAuditCommitted,
  withAuditedAdminTx,
  type AdminAccess,
} from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  assertNoUnmaskedPii,
  createMemberReveals,
  createRevealStore,
  MEMBER_VIEW_ACTION,
  memberInScope,
  recordMemberView,
} from './index';

// MOD-05-API-01 on PostgreSQL: `POST /admin/v1/members/{id}/pii/reveal` (plan §4.1; rules 1–3
// and 7) and the `member.view` helper. Members and admins carry this run's id and are removed
// afterwards; values are synthetic.

const url = process.env.ADMIN_DATABASE_URL;
const REASON = 'Safety escalation: calling the member back';

describe.skipIf(!url)('the PII reveal on PostgreSQL (MOD-05-API-01)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let revealer: Who;
  let stale: Who;
  let reader: Who;
  let ghana: Who;
  let lagos: Who;

  interface Member {
    id: string;
    email: string;
    phone: string;
    birthDate: string;
    firstName: string;
    lastName: string;
  }
  let nigerian: Member;
  let ghanaian: Member;
  let abuja: Member;
  let erased: Member;

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `mfive_${key}_${letters}`, name: `Test ${key}`, description: 'MOD-05 test' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row!.id, permissionKey });
      }
      return row!.id;
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (
    label: string,
    roleId: string,
    scope: { kind: 'global' | 'country' | 'city'; value: string | null } = {
      kind: 'global',
      value: null,
    },
    reauthAt = new Date(),
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Member Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user!.id;
      await tx
        .insert(adminUserRoles)
        .values({ adminId: id, roleId, scopeKind: scope.kind, scopeValue: scope.value });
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
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    await withAdminTx(database, (tx) =>
      tx.update(adminSessions).set({ reauthAt }).where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  const makeMember = async (
    label: string,
    country: string,
    cityId: number,
    status = 'active',
  ): Promise<Member> => {
    const digits = String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0');
    const member = {
      email: `pii.${label}.${run}@example.test`,
      phone: `+234803${digits}`,
      birthDate: '1995-06-15',
      firstName: `Synthia${letters}`,
      lastName: `Testerson${letters}`,
    };
    const id = await withAdminTx(database, async (tx) => {
      const [user] = (await tx.execute(sql`
        INSERT INTO users (email, first_name, last_name, status, onboarding_step, country,
                           deleted_at)
        VALUES (${member.email}, ${member.firstName}, ${member.lastName}, ${status}::account_status_t,
                10, ${country}, ${status === 'deleted' ? sql`now()` : sql`NULL`})
        RETURNING id`)) as unknown as { id: string }[];
      await tx.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                              city_id)
        VALUES (${user!.id}::uuid, 'Synthetic', ${member.birthDate}::date, 'woman', 'men',
                'long_term', ${cityId})`);
      await tx.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country, verified_at)
        VALUES (${user!.id}::uuid, ${member.phone}, 'NG', now())`);
      return user!.id;
    });
    members.push(id);
    return { id, ...member };
  };

  const reveal = (who: Who, memberId: string, body: unknown) =>
    app.request(`/admin/v1/members/${memberId}/pii/reveal`, {
      method: 'POST',
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'content-type': 'application/json',
        'user-agent': 'member-admin-test',
      },
      body: JSON.stringify(body),
    });

  const problem = async (res: Response) => ((await res.json()) as { reason: string }).reason;

  const auditRows = (adminId: string, action: string) =>
    database.db
      .select()
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.adminId, adminId), eq(adminAuditLog.action, action)));

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    const pii = await role('pii', ['users.read', 'users.pii.read']);
    const readOnly = await role('read', ['users.read']);
    revealer = await makeAdmin('m5-revealer', pii);
    stale = await makeAdmin('m5-stale', pii, undefined, new Date(Date.now() - 86_400_000));
    reader = await makeAdmin('m5-reader', readOnly);
    ghana = await makeAdmin('m5-ghana', pii, { kind: 'country', value: 'GH' });
    lagos = await makeAdmin('m5-lagos', pii, { kind: 'city', value: '1' });
    // Seeded cities: 1 Lagos and 2 Abuja (NG), 3 Accra (GH).
    nigerian = await makeMember('ng', 'NG', 1);
    abuja = await makeMember('abuja', 'NG', 2);
    ghanaian = await makeMember('gh', 'GH', 3);
    erased = await makeMember('erased', 'NG', 1, 'deleted');
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        memberAdmin: { reveals: createMemberReveals({ store: createRevealStore(database) }) },
      },
    });
  }, 60_000);

  afterAll(async () => {
    // A cascading delete of users takes the shared-tables lock (test-env.ts).
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (members.length > 0) {
            await tx.execute(
              sql`DELETE FROM users WHERE id IN (${sql.join(
                members.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})`,
            );
          }
          if (admins.length > 0) {
            await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
            await tx
              .update(adminSessions)
              .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
              .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
          }
          if (roleIds.length > 0) {
            await tx
              .delete(adminRolePermissions)
              .where(inArray(adminRolePermissions.roleId, roleIds));
            await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          }
        }),
      url,
    );
    await database.close();
  });

  test('reveal: each field unmasked, the window from admin.pii_reveal_seconds, no-store', async () => {
    const expected = {
      email: nigerian.email,
      phone: nigerian.phone,
      birth_date: nigerian.birthDate,
      first_name: nigerian.firstName,
      last_name: nigerian.lastName,
    } as const;
    for (const field of Object.keys(expected) as (keyof typeof expected)[]) {
      const before = Date.now();
      const res = await reveal(revealer, nigerian.id, { fields: [field], reason: REASON });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = (await res.json()) as {
        member_id: string;
        fields: Record<string, string | null>;
        reveal_until: string;
      };
      expect(body.member_id).toBe(nigerian.id);
      expect(body.fields).toEqual({ [field]: expected[field] });
      // The seeded 300 seconds (migration 0055).
      const window = Date.parse(body.reveal_until) - before;
      expect(window).toBeGreaterThanOrEqual(299_000);
      expect(window).toBeLessThanOrEqual(301_000 + (Date.now() - before));
    }
  });

  test('the audit row names the fields only, never a value (rule 3)', async () => {
    const earlier = new Set(
      (await auditRows(revealer.adminId, 'member.pii.reveal')).map((row) => row.id),
    );
    const res = await reveal(revealer, nigerian.id, {
      fields: ['email', 'phone'],
      reason: REASON,
    });
    expect(res.status).toBe(200);
    // Exactly one row for this reveal.
    const rows = (await auditRows(revealer.adminId, 'member.pii.reveal')).filter(
      (row) => !earlier.has(row.id),
    );
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      actorKind: 'admin',
      sessionId: revealer.sessionId,
      permissionKey: 'users.pii.read',
      targetType: 'users',
      targetId: nigerian.id,
      reason: REASON,
      before: null,
      after: { revealed: ['email', 'phone'] },
      userAgent: 'member-admin-test',
    });
    // The whole row: before, after, reason and every other column.
    assertNoUnmaskedPii(row, {
      email: nigerian.email,
      phone: nigerian.phone,
      birthDate: nigerian.birthDate,
      firstName: nigerian.firstName,
      lastName: nigerian.lastName,
    });
  });

  test('422: an unknown field, a repeated field, no field, no reason', async () => {
    const bodies = [
      { fields: ['email', 'password_hash'], reason: REASON },
      { fields: ['email', 'email'], reason: REASON },
      { fields: [], reason: REASON },
      { fields: ['email'] },
      { fields: ['email'], reason: 'no' },
      { fields: ['email'], reason: REASON, extra: true },
    ];
    for (const body of bodies) {
      const res = await reveal(revealer, nigerian.id, body);
      expect({ body, status: res.status }).toEqual({ body, status: 422 });
      expect(await problem(res)).toBe('validation');
    }
  });

  test('403: without users.pii.read; without a fresh step-up (reauth_required)', async () => {
    const denied = await reveal(reader, nigerian.id, { fields: ['email'], reason: REASON });
    expect(denied.status).toBe(403);
    expect(await problem(denied)).toBe('permission');
    const stepUp = await reveal(stale, nigerian.id, { fields: ['email'], reason: REASON });
    expect(stepUp.status).toBe(403);
    expect(await problem(stepUp)).toBe('reauth_required');
    expect(await auditRows(reader.adminId, 'member.pii.reveal')).toHaveLength(0);
    expect(await auditRows(stale.adminId, 'member.pii.reveal')).toHaveLength(0);
  });

  test('404 out of scope (country and city grants), unknown or erased; nothing audited', async () => {
    const asked = { fields: ['email'], reason: REASON };
    // Country-scoped: Ghana only.
    expect((await reveal(ghana, ghanaian.id, asked)).status).toBe(200);
    const outside = await reveal(ghana, nigerian.id, asked);
    expect(outside.status).toBe(404);
    expect(await problem(outside)).toBe('not_found');
    // City-scoped: Lagos only.
    expect((await reveal(lagos, nigerian.id, asked)).status).toBe(200);
    expect((await reveal(lagos, abuja.id, asked)).status).toBe(404);
    // Unknown and erased members, even to a global grant.
    expect((await reveal(revealer, crypto.randomUUID(), asked)).status).toBe(404);
    expect((await reveal(revealer, erased.id, asked)).status).toBe(404);
    const targets = async (who: Who) =>
      (await auditRows(who.adminId, 'member.pii.reveal')).map((row) => row.targetId).sort();
    expect(await targets(ghana)).toEqual([ghanaian.id]);
    expect(await targets(lagos)).toEqual([nigerian.id]);
    expect(await targets(revealer)).not.toContain(erased.id);
  });

  test('without the reveal wired the route answers 503 after its guard', async () => {
    const base = testAppDeps();
    const unwired = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
      },
    });
    const res = await unwired.request(`/admin/v1/members/${nigerian.id}/pii/reveal`, {
      method: 'POST',
      headers: {
        cookie: revealer.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ fields: ['email'], reason: REASON }),
    });
    expect(res.status).toBe(503);
    expect(await problem(res)).toBe('dependency_unavailable');
  });

  test('memberInScope: in scope true, out of scope false, unknown or erased false (rule 2)', async () => {
    const check = (who: Who, memberId: string) =>
      memberInScope(database, who.adminId, 'users.pii.read', memberId);
    expect(await check(ghana, ghanaian.id)).toBe(true);
    expect(await check(ghana, nigerian.id)).toBe(false);
    expect(await check(lagos, nigerian.id)).toBe(true);
    expect(await check(lagos, abuja.id)).toBe(false);
    expect(await check(revealer, abuja.id)).toBe(true);
    expect(await check(revealer, crypto.randomUUID())).toBe(false);
    expect(await check(revealer, erased.id)).toBe(false);
    // Not held at all: no scope covers anything.
    expect(await check(reader, nigerian.id)).toBe(false);
    // The member row read in the caller's transaction.
    expect(
      await withAdminTx(database, (tx) =>
        memberInScope(database, ghana.adminId, 'users.pii.read', ghanaian.id, tx),
      ),
    ).toBe(true);
  });

  test('recordMemberView writes exactly one member.view row, with no before or after (rule 7)', async () => {
    const requestId = `m5-view-${run}`;
    const committed: string[] = [];
    const stop = onAuditCommitted((appended) => {
      committed.push(...appended.map((row) => row.action));
    });
    try {
      await withAuditedAdminTx(
        database,
        {
          actorKind: 'admin',
          adminId: reader.adminId,
          sessionId: reader.sessionId,
          permissionKey: 'users.read',
          requestId,
        },
        (_tx, audit) => recordMemberView(audit, nigerian.id),
      );
    } finally {
      stop();
    }
    // Committed rows reach the `audit.appended` listeners, as every admin audit row does.
    expect(committed).toContain(MEMBER_VIEW_ACTION);
    const rows = await database.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.requestId, requestId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: MEMBER_VIEW_ACTION,
      adminId: reader.adminId,
      permissionKey: 'users.read',
      targetType: 'users',
      targetId: nigerian.id,
      before: null,
      after: null,
    });
  });

  test('member.view rolls back with the read that failed', async () => {
    const requestId = `m5-view-fail-${run}`;
    await expect(
      withAuditedAdminTx(
        database,
        { actorKind: 'admin', adminId: reader.adminId, permissionKey: 'users.read', requestId },
        async (_tx, audit) => {
          await recordMemberView(audit, nigerian.id);
          throw new Error('the read failed');
        },
      ),
    ).rejects.toThrow('the read failed');
    const rows = await database.db
      .select({ id: adminAuditLog.id })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.requestId, requestId));
    expect(rows).toHaveLength(0);
  });
});

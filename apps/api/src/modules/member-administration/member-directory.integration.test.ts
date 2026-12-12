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
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  assertNoUnmaskedPii,
  createMemberDirectory,
  IDENTIFIER_SEARCH_ACTION,
  MEMBER_EXPORT_ACTION,
  registerMemberExportExecutors,
} from './index';

// MOD-05-API-02 on PostgreSQL: `GET /admin/v1/members` and `POST /admin/v1/members/exports`
// (plan §4.1; rules 2–4; TRX-211, GAP-MOD05-08). Members and admins carry this run's id and are
// removed afterwards; every list is narrowed by this run's nickname prefix, so rows other suites
// leave in the shared database never reach an assertion.

const url = process.env.ADMIN_DATABASE_URL;
const REASON = 'Quarterly safety review of flagged members';

describe.skipIf(!url)('the member directory on PostgreSQL (MOD-05-API-02)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  /** Every member of this run has a nickname starting with this. */
  const PREFIX = `Dz${letters.slice(0, 6)}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let reader: Who;
  let ghana: Who;
  let accra: Who;
  let nobody: Who;
  let exporter: Who;
  let decider: Who;
  let ghanaExporter: Who;

  interface Member {
    id: string;
    email: string;
    phone: string;
    birthDate: string;
    firstName: string;
    lastName: string;
    nickname: string;
  }
  const made: Record<string, Member> = {};

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `mfived_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'MOD-05 test',
        })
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
    roleId: string | null,
    scope: { kind: 'global' | 'country' | 'city'; value: string | null } = {
      kind: 'global',
      value: null,
    },
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Directory Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user!.id;
      if (roleId) {
        await tx
          .insert(adminUserRoles)
          .values({ adminId: id, roleId, scopeKind: scope.kind, scopeValue: scope.value });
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
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  let n = 0;
  const makeMember = async (
    label: string,
    values: {
      country?: string;
      cityId?: number;
      status?: string;
      plan?: string;
      gender?: 'man' | 'woman';
      intention?: string;
      createdDaysAgo?: number;
    } = {},
  ): Promise<Member> => {
    n += 1;
    const digits = String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0');
    const member = {
      email: `dir.${label}.${run}@example.test`,
      phone: `+234803${digits}`,
      birthDate: '1994-03-02',
      firstName: `Synthia${letters}`,
      lastName: `Directory${letters}`,
      nickname: `${PREFIX}${'abcdefghij'[n % 10]}${label.slice(0, 6)}`,
    };
    const status = values.status ?? 'active';
    const id = await withAdminTx(database, async (tx) => {
      const [user] = (await tx.execute(sql`
        INSERT INTO users (email, first_name, last_name, status, plan, onboarding_step, country,
                           deleted_at, created_at)
        VALUES (${member.email}, ${member.firstName}, ${member.lastName}, ${status}::account_status_t,
                ${values.plan ?? 'free'}::plan_t, 10, ${values.country ?? 'NG'},
                ${status === 'deleted' ? sql`now()` : sql`NULL`},
                now() - make_interval(days => ${values.createdDaysAgo ?? n}))
        RETURNING id`)) as unknown as { id: string }[];
      await tx.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id)
        VALUES (${user!.id}::uuid, ${member.nickname}, ${member.birthDate}::date,
                ${values.gender ?? 'woman'}::gender_t, 'men', ${values.intention ?? 'long_term'}::intention_t,
                ${values.cityId ?? 1})`);
      await tx.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country, verified_at)
        VALUES (${user!.id}::uuid, ${member.phone}, 'NG', now())`);
      return user!.id;
    });
    members.push(id);
    const full = { id, ...member };
    made[label] = full;
    return full;
  };

  const headers = (who: Who) => ({
    cookie: who.cookie,
    'cf-connecting-ip': '203.0.113.9',
    'content-type': 'application/json',
    'user-agent': 'member-directory-test',
  });
  const list = async (who: Who, query: Record<string, string> = {}) => {
    const params = new URLSearchParams({ q: PREFIX.toLowerCase(), ...query });
    const res = await app.request(`/admin/v1/members?${params}`, { headers: headers(who) });
    return {
      res,
      body: (await res.json()) as { items: { id: string; nickname: string }[] } & Record<
        string,
        unknown
      >,
    };
  };
  const ids = (body: { items: { id: string }[] }) => body.items.map((item) => item.id).sort();
  const exportRequest = (who: Who, body: unknown, key = crypto.randomUUID()) =>
    app.request('/admin/v1/members/exports', {
      method: 'POST',
      headers: { ...headers(who), 'idempotency-key': key },
      body: JSON.stringify(body),
    });
  /** Every audit action `adminId` wrote at or after `since`, sorted: the whole set a request wrote. */
  const actionsSince = async (adminId: string, since: Date) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.adminId, adminId),
            sql`${adminAuditLog.createdAt} >= ${since.toISOString()}::timestamptz`,
          ),
        )
    )
      .map((row) => row.action)
      .sort();
  const auditRows = (adminId: string, action: string) =>
    database.db
      .select()
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.adminId, adminId), eq(adminAuditLog.action, action)));

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerMemberExportExecutors(access.approvalRegistry);
    const read = await role('read', ['users.read']);
    // Deciding an approval needs `approvals.decide` too (MOD-01); asking needs only `users.export`.
    const exports = await role('export', ['users.read', 'users.export', 'approvals.decide']);
    reader = await makeAdmin('m5d-reader', read);
    ghana = await makeAdmin('m5d-ghana', read, { kind: 'country', value: 'GH' });
    accra = await makeAdmin('m5d-accra', read, { kind: 'city', value: '3' });
    nobody = await makeAdmin('m5d-nobody', null);
    exporter = await makeAdmin('m5d-exporter', exports);
    decider = await makeAdmin('m5d-decider', exports);
    ghanaExporter = await makeAdmin('m5d-ghexp', exports, { kind: 'country', value: 'GH' });
    // Seeded cities: 1 Lagos and 2 Abuja (NG), 3 Accra (GH).
    await makeMember('lagos', { country: 'NG', cityId: 1, plan: 'gold', gender: 'woman' });
    await makeMember('abuja', { country: 'NG', cityId: 2, intention: 'friends', gender: 'man' });
    await makeMember('accra', { country: 'GH', cityId: 3, status: 'suspended' });
    await makeMember('erased', { country: 'NG', cityId: 1, status: 'deleted' });
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        memberAdmin: { directory: createMemberDirectory(database) },
      },
    });
  }, 60_000);

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(
            sql`DELETE FROM admin_exports WHERE requested_by IN (${sql.join(
              admins.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`,
          );
          if (members.length > 0) {
            await tx.execute(
              sql`DELETE FROM users WHERE id IN (${sql.join(
                members.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})`,
            );
          }
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx
            .update(adminSessions)
            .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
            .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
        }),
      url,
    );
    await database.close();
  });

  test('a global reader sees every member newest first, erased ones included; pages of the asked size', async () => {
    const { res, body } = await list(reader);
    expect(res.status).toBe(200);
    expect(body.items.map((item) => item.nickname)).toEqual(
      ['lagos', 'abuja', 'accra', 'erased'].map((label) => made[label]!.nickname),
    );
    const erased = body.items.find((item) => item.id === made.erased!.id) as Record<
      string,
      unknown
    >;
    expect(erased).toMatchObject({ status: 'deleted', age: expect.any(Number) });
    const firstPage = await list(reader, { limit: '25', sort: 'created_at:asc' });
    expect(firstPage.body.items[0]!.id).toBe(made.erased!.id);
  });

  test('scope (rule 2): a country grant sees its country, a city grant its city, no grant nothing', async () => {
    expect(ids((await list(ghana)).body)).toEqual([made.accra!.id]);
    expect(ids((await list(accra)).body)).toEqual([made.accra!.id]);
    expect((await list(nobody)).res.status).toBe(403);
  });

  test('filters narrow the list: status, plan, country, city, gender, intention, restriction-free', async () => {
    expect(ids((await list(reader, { status: 'suspended' })).body)).toEqual([made.accra!.id]);
    expect(ids((await list(reader, { plan: 'gold' })).body)).toEqual([made.lagos!.id]);
    expect(ids((await list(reader, { country: 'GH' })).body)).toEqual([made.accra!.id]);
    expect(ids((await list(reader, { city: '2' })).body)).toEqual([made.abuja!.id]);
    expect(ids((await list(reader, { gender: 'man' })).body)).toEqual([made.abuja!.id]);
    expect(ids((await list(reader, { intention: 'friends' })).body)).toEqual([made.abuja!.id]);
    expect((await list(reader, { status: 'nope' })).res.status).toBe(422);
  });

  test('an e-mail or phone search finds the member and writes member.search.identifier with the query masked; a nickname search writes nothing (rule 4)', async () => {
    const before = (await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION)).length;
    const byEmail = await app.request(
      `/admin/v1/members?${new URLSearchParams({ q: made.abuja!.email })}`,
      { headers: headers(reader) },
    );
    expect(ids((await byEmail.json()) as { items: { id: string }[] })).toEqual([made.abuja!.id]);
    const byPhone = await app.request(
      `/admin/v1/members?${new URLSearchParams({ q: made.lagos!.phone })}`,
      { headers: headers(reader) },
    );
    expect(ids((await byPhone.json()) as { items: { id: string }[] })).toEqual([made.lagos!.id]);
    const rows = await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION);
    expect(rows).toHaveLength(before + 2);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(made.abuja!.email);
    expect(text).not.toContain(made.lagos!.phone);
    await list(reader);
    expect(await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION)).toHaveLength(before + 2);
  });

  test('no directory page carries an unmasked personal field (rule 3)', async () => {
    const { body } = await list(reader);
    for (const member of Object.values(made)) {
      assertNoUnmaskedPii(body, {
        email: member.email,
        phone: member.phone,
        birthDate: member.birthDate,
        firstName: member.firstName,
        lastName: member.lastName,
      });
    }
  });

  test('export request: 202 and member.export.request; approved, one A09 members export queued with the ids; a retry of the approval queues no second', async () => {
    const asked = new Date(Date.now() - 1000);
    const res = await exportRequest(exporter, {
      member_ids: [made.lagos!.id, made.abuja!.id],
      reason: REASON,
    });
    expect(res.status).toBe(202);
    const { approval_id } = (await res.json()) as { approval_id: string };
    expect(await actionsSince(exporter.adminId, asked)).toEqual([
      `${MEMBER_EXPORT_ACTION}.request`,
    ]);
    const decided = new Date(Date.now() - 1000);
    const approved = await access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'member-directory-test' },
        adminId: decider.adminId,
        sessionId: decider.sessionId,
      },
      approval_id,
      null,
    );
    expect(approved).toMatchObject({ ok: true });
    const exports = await database.db.execute<{
      module: string;
      kind: string;
      format: string;
      filters: { member_ids: string[] };
      requested_by: string;
    }>(sql`
      SELECT module, kind, format, filters, requested_by::text AS requested_by
        FROM admin_exports WHERE approval_id = ${approval_id}::uuid`);
    expect([...exports]).toHaveLength(1);
    expect(exports[0]).toMatchObject({
      module: 'A09',
      kind: 'members',
      format: 'csv',
      requested_by: exporter.adminId,
    });
    expect([...exports[0]!.filters.member_ids].sort()).toEqual(
      [made.lagos!.id, made.abuja!.id].sort(),
    );
    expect(await actionsSince(decider.adminId, decided)).toEqual(
      ['approval.approve', 'approval.execute', MEMBER_EXPORT_ACTION].sort(),
    );
    // A second approve of the executed request is refused and queues nothing more.
    const again = await access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'member-directory-test' },
        adminId: decider.adminId,
        sessionId: decider.sessionId,
      },
      approval_id,
      null,
    );
    expect(again.ok).toBe(false);
    const [count] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_exports WHERE approval_id = ${approval_id}::uuid`);
    expect(Number(count!.n)).toBe(1);
  });

  test('export: a member outside the requester scope, unknown or erased is 404 and nothing is audited', async () => {
    const since = new Date(Date.now() - 1000);
    for (const member_ids of [
      [made.accra!.id, made.lagos!.id],
      [crypto.randomUUID()],
      [made.erased!.id],
    ]) {
      const res = await exportRequest(ghanaExporter, { member_ids, reason: REASON });
      expect(res.status).toBe(404);
    }
    expect(await actionsSince(ghanaExporter.adminId, since)).toEqual([]);
    expect(
      (await exportRequest(ghanaExporter, { member_ids: [made.accra!.id], reason: REASON })).status,
    ).toBe(202);
  });

  test('export: more members than admin.bulk_action_max is refused, as is a list over 50', async () => {
    const tooMany = Array.from({ length: 51 }, () => crypto.randomUUID());
    expect((await exportRequest(exporter, { member_ids: tooMany, reason: REASON })).status).toBe(
      422,
    );
    const [kept] = await database.db.execute<{ value: unknown }>(sql`
      SELECT value FROM remote_config WHERE key = 'admin.bulk_action_max'`);
    await database.db.execute(
      sql`UPDATE remote_config SET value = '1' WHERE key = 'admin.bulk_action_max'`,
    );
    try {
      const res = await exportRequest(exporter, {
        member_ids: [made.lagos!.id, made.abuja!.id],
        reason: REASON,
      });
      expect(res.status).toBe(422);
    } finally {
      await database.db.execute(sql`
        UPDATE remote_config SET value = ${JSON.stringify(kept?.value ?? 50)}::jsonb
         WHERE key = 'admin.bulk_action_max'`);
    }
  });
});

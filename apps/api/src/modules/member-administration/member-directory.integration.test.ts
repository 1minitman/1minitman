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
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  assertNoUnmaskedPii,
  createMemberDirectory,
  IDENTIFIER_SEARCH_ACTION,
  MEMBER_EXPORT_ACTION,
  MEMBER_EXPORT_MODULE,
  memberExportExecutor,
  memberExportScopeCheck,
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
      /** After the run's prefix; else a letter and the label. */
      nicknameTail?: string;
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
      nickname: `${PREFIX}${values.nicknameTail ?? `${'abcdefghij'[n % 10]}${label.slice(0, 6)}`}`,
    };
    const status = values.status ?? 'active';
    const id = await withAdminTx(database, async (tx) => {
      const [user] = (await tx.execute(sql`
        INSERT INTO users (email, first_name, last_name, status, plan, onboarding_step,
                           deleted_at, created_at)
        VALUES (${member.email}, ${member.firstName}, ${member.lastName}, ${status}::account_status_t,
                ${values.plan ?? 'free'}::plan_t, 10,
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
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(id, values.country ?? 'NG', values.cityId ?? 1);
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
  /** `POST /members/search` (GAP-MOD05-18): the identifier in the body, the filters in the URL. */
  const search = (who: Who, q: string, query: Record<string, string> = {}) =>
    app.request(`/admin/v1/members/search?${new URLSearchParams(query)}`, {
      method: 'POST',
      headers: headers(who),
      body: JSON.stringify({ q }),
    });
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
    // P-1043 (TRX-819): a stand-in signer, so the download link reaches its scope check.
    access = createAdminAccess({
      appEnv: 'local',
      database,
      exportsStorage: {
        presignDownload: (ref, options) => ({
          url: `https://store.example/${ref.key}?expires=${options?.expiresInSeconds ?? 0}`,
          expiresAt: new Date(Date.now() + (options?.expiresInSeconds ?? 0) * 1000),
        }),
      },
    });
    registerMemberExportExecutors(access.approvalRegistry);
    access.exportScopes.register(MEMBER_EXPORT_MODULE, memberExportScopeCheck(database));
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
    await makeMember('like', { country: 'NG', cityId: 1, nicknameTail: 'zabcq' });
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: {
          readMe: access.readMe,
          approvals: access.approvals,
          exports: access.exports,
        },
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
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  test('a global reader sees every member newest first, erased ones included; pages of the asked size', async () => {
    const { res, body } = await list(reader);
    expect(res.status).toBe(200);
    expect(body.items.map((item) => item.nickname)).toEqual(
      ['lagos', 'abuja', 'accra', 'erased', 'like'].map((label) => made[label]!.nickname),
    );
    const erased = body.items.find((item) => item.id === made.erased!.id) as Record<
      string,
      unknown
    >;
    expect(erased).toMatchObject({ status: 'deleted', age: expect.any(Number) });
    const firstPage = await list(reader, { limit: '25', sort: 'created_at:asc' });
    expect(firstPage.body.items[0]!.id).toBe(made.like!.id);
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
    const byEmail = await search(reader, made.abuja!.email);
    expect(byEmail.status).toBe(200);
    expect(byEmail.headers.get('cache-control')).toBe('no-store');
    expect(ids((await byEmail.json()) as { items: { id: string }[] })).toEqual([made.abuja!.id]);
    // Spaced as typed; the directory's filters still apply from the query string.
    const spaced = made.lagos!.phone.replace(/^(\+\d{3})(\d{3})/, '$1 $2 ');
    const byPhone = await search(reader, spaced, { plan: 'gold' });
    expect(byPhone.status).toBe(200);
    expect(ids((await byPhone.json()) as { items: { id: string }[] })).toEqual([made.lagos!.id]);
    const filteredOut = await search(reader, made.lagos!.phone, { plan: 'free' });
    expect(ids((await filteredOut.json()) as { items: { id: string }[] })).toEqual([]);
    const rows = await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION);
    expect(rows).toHaveLength(before + 3);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(made.abuja!.email);
    expect(text).not.toContain(made.lagos!.phone);
    await list(reader);
    expect(await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION)).toHaveLength(before + 3);
  });

  test('P-1042: an identifier search records the member it found as its target and in member_ids; a search that finds no one records none', async () => {
    const latest = async () =>
      (await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION))
        .sort((x, y) => x.id - y.id)
        .at(-1);
    expect((await search(reader, made.abuja!.email)).status).toBe(200);
    expect(await latest()).toMatchObject({
      targetType: 'users',
      targetId: made.abuja!.id,
      after: { kind: 'email', member_ids: [made.abuja!.id] },
    });
    // Found, then filtered out by the directory's filters: nothing answered, nothing named.
    expect(
      ids(
        (await (await search(reader, made.lagos!.phone, { plan: 'free' })).json()) as {
          items: { id: string }[];
        },
      ),
    ).toEqual([]);
    const none = await latest();
    expect(none).toMatchObject({ targetType: 'users', targetId: null, after: { member_ids: [] } });
    // The masked query only, as before: never the address or the number.
    const text = JSON.stringify(none);
    expect(text).not.toContain(made.lagos!.phone);
  });

  test('GAP-MOD05-18: GET q refuses an e-mail or phone, whole or part, with a 422 that never repeats it; a nickname or last-8 id still answers', async () => {
    const before = (await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION)).length;
    const partOfAddress = made.abuja!.email.slice(0, made.abuja!.email.indexOf('@') + 4);
    const spaced = made.lagos!.phone.replace(/^(\+\d{3})(\d{3})/, '$1 $2 ');
    const local = `0${made.lagos!.phone.slice(4)}`;
    for (const q of [
      made.abuja!.email,
      made.lagos!.phone,
      spaced,
      partOfAddress,
      '+23480',
      local,
      `tel ${local}`,
    ]) {
      const res = await app.request(`/admin/v1/members?${new URLSearchParams({ q })}`, {
        headers: headers(reader),
      });
      expect(res.status).toBe(422);
      const body = await res.text();
      expect(body).toContain('"q"');
      expect(body).not.toContain(q);
      expect(body).not.toContain(made.lagos!.phone.slice(4));
      expect(body).not.toContain(made.abuja!.email.slice(0, 8));
    }
    expect(await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION)).toHaveLength(before);
    expect(ids((await list(reader, { q: made.lagos!.nickname })).body)).toEqual([made.lagos!.id]);
    expect(ids((await list(reader, { q: made.lagos!.id.slice(-8) })).body)).toEqual([
      made.lagos!.id,
    ]);
    // An id is checked before the digit rule: one of digits only, or its last 8, is not refused.
    for (const q of ['12345678-1234-7234-8234-123456789012', '12345678']) {
      expect({ q, status: (await list(reader, { q })).res.status }).toEqual({ q, status: 200 });
    }
  });

  test('POST search: a nickname or id is 422 without repeating it; part of an address matches no one and is not audited; scope applies (rule 2)', async () => {
    const before = (await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION)).length;
    for (const q of [made.lagos!.nickname, made.lagos!.id.slice(-8)]) {
      const res = await search(reader, q);
      expect(res.status).toBe(422);
      expect(await res.text()).not.toContain(q);
    }
    const part = await search(
      reader,
      made.abuja!.email.slice(0, made.abuja!.email.indexOf('@') + 4),
    );
    expect(part.status).toBe(200);
    expect(ids((await part.json()) as { items: { id: string }[] })).toEqual([]);
    expect(await auditRows(reader.adminId, IDENTIFIER_SEARCH_ACTION)).toHaveLength(before);
    const outside = await search(ghana, made.lagos!.email);
    expect(ids((await outside.json()) as { items: { id: string }[] })).toEqual([]);
    const inside = await search(ghana, made.accra!.email);
    expect(ids((await inside.json()) as { items: { id: string }[] })).toEqual([made.accra!.id]);
    expect((await search(nobody, made.lagos!.email)).status).toBe(403);
    expect(
      (
        await app.request('/admin/v1/members/search', {
          method: 'POST',
          headers: headers(reader),
          body: JSON.stringify({ q: made.lagos!.email, extra: 1 }),
        })
      ).status,
    ).toBe(422);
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

  test('scope none (rule 2): an admin with no country, city or global grant lists nobody and can export nobody', async () => {
    const directory = createMemberDirectory(database);
    const page = await directory.list({ actorKind: 'system' } as never, nobody.adminId, {
      query: { limit: 100, sort: 'created_at:desc' },
      q: PREFIX.toLowerCase(),
      filters: {},
    });
    expect(page.items).toEqual([]);
    expect(await directory.allInScope(nobody.adminId, 'users.export', [made.lagos!.id])).toBe(
      false,
    );
  });

  describe('P-1207 (GAP-MOD05-16): last-active and nickname sorts', () => {
    /**
     * Seven members of their own, signed up inside one hour of 1981 that only this run uses, so
     * the sign-up filter isolates them. Two share a last-active instant and a case-blind nickname;
     * three were never active; three have no profile, so no nickname.
     */
    const SORTED = ['a', 'b', 'c', 'd', 'e', 'f', 'g'] as const;
    type Label = (typeof SORTED)[number];
    const sorted: Partial<Record<Label, string>> = {};
    const window = new Date(Date.UTC(1981, 0, 1) + (Number.parseInt(run, 16) % 400_000) * 60_000);
    const windowQuery = {
      signed_up_from: window.toISOString(),
      signed_up_to: new Date(window.getTime() + 3_600_000).toISOString(),
    };
    const nick = `Sx${letters.slice(0, 6)}`;

    beforeAll(async () => {
      const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
      const twoHoursAgo = new Date(Date.now() - 7_200_000).toISOString();
      const halfHourAgo = new Date(Date.now() - 1_800_000).toISOString();
      const plan: Record<Label, { lastActive: string | null; nickname: string | null }> = {
        a: { lastActive: hourAgo, nickname: `${nick}b` },
        b: { lastActive: hourAgo, nickname: `${nick}B` },
        c: { lastActive: twoHoursAgo, nickname: `${nick}a` },
        d: { lastActive: null, nickname: `${nick}c` },
        e: { lastActive: null, nickname: null },
        f: { lastActive: null, nickname: null },
        g: { lastActive: halfHourAgo, nickname: null },
      };
      await withAdminTx(database, async (tx) => {
        for (const [i, label] of SORTED.entries()) {
          const { lastActive, nickname } = plan[label];
          const [user] = (await tx.execute(sql`
            INSERT INTO users (email, first_name, last_name, status, plan, onboarding_step,
                               created_at, last_active_at)
            VALUES (${`dir.sort${label}.${run}@example.test`}, ${`Synthia${letters}`},
                    ${`Directory${letters}`}, 'active', 'free', 10,
                    ${new Date(window.getTime() + (i + 1) * 60_000).toISOString()}::timestamptz,
                    ${lastActive}::timestamptz)
            RETURNING id`)) as unknown as { id: string }[];
          if (nickname) {
            await tx.execute(sql`
              INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id)
              VALUES (${user!.id}::uuid, ${nickname}, '1994-03-02', 'woman', 'men', 'long_term', 1)`);
          }
          members.push(user!.id);
          sorted[label] = user!.id;
        }
      });
    });

    const idsOf = (labels: readonly Label[]) => labels.map((label) => sorted[label]!);
    /** The labels in id order: the tie-break, ascending or descending. */
    const byId = (labels: readonly Label[], direction: 'asc' | 'desc') => {
      const order = [...labels].sort((x, y) => (sorted[x]! < sorted[y]! ? -1 : 1));
      return direction === 'asc' ? order : order.reverse();
    };
    const expected = (): Record<string, Label[]> => ({
      'created_at:desc': ['g', 'f', 'e', 'd', 'c', 'b', 'a'],
      'created_at:asc': ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      // Never-active members last both ways; a and b share an instant, so the id decides.
      'last_active_at:desc': [
        'g',
        ...byId(['a', 'b'], 'desc'),
        'c',
        ...byId(['d', 'e', 'f'], 'desc'),
      ],
      'last_active_at:asc': ['c', ...byId(['a', 'b'], 'asc'), 'g', ...byId(['d', 'e', 'f'], 'asc')],
      // "…b" and "…B" are one nickname case-blind; no nickname (no profile) last both ways.
      'nickname:asc': ['c', ...byId(['a', 'b'], 'asc'), 'd', ...byId(['e', 'f', 'g'], 'asc')],
      'nickname:desc': ['d', ...byId(['a', 'b'], 'desc'), 'c', ...byId(['e', 'f', 'g'], 'desc')],
    });
    const page = async (query: Record<string, string>) => {
      const res = await app.request(
        `/admin/v1/members?${new URLSearchParams({ ...windowQuery, ...query })}`,
        { headers: headers(reader) },
      );
      return {
        status: res.status,
        body: (await res.json()) as {
          items: { id: string; last_active_at: string | null; nickname: string | null }[];
          next_cursor: string | null;
        },
      };
    };

    test('each sort orders the members, the id breaking ties, nulls last both ways; created_at:desc stays the default', async () => {
      for (const [sort, labels] of Object.entries(expected())) {
        const { status, body } = await page({ sort });
        expect({ sort, status }).toEqual({ sort, status: 200 });
        expect({ sort, ids: body.items.map((item) => item.id) }).toEqual({
          sort,
          ids: idsOf(labels),
        });
      }
      const fallback = await page({});
      expect(fallback.body.items.map((item) => item.id)).toEqual(
        idsOf(expected()['created_at:desc']!),
      );
      // The bare field is its first listed direction (MOD-01-API-followup-list-sort-form).
      expect((await page({ sort: 'last_active_at' })).body.items.map((item) => item.id)).toEqual(
        idsOf(expected()['last_active_at:desc']!),
      );
      expect((await page({ sort: 'nickname' })).body.items.map((item) => item.id)).toEqual(
        idsOf(expected()['nickname:asc']!),
      );
      const never = (await page({ sort: 'last_active_at:asc' })).body.items.slice(-3);
      expect(never.map((item) => item.last_active_at)).toEqual([null, null, null]);
      const nameless = (await page({ sort: 'nickname:desc' })).body.items.slice(-3);
      expect(nameless.map((item) => item.nickname)).toEqual([null, null, null]);
      expect((await page({ sort: 'last_seen:desc' })).status).toBe(422);
    });

    test('paging across the NULL block, forwards and back, has no duplicate and no gap', async () => {
      const directory = createMemberDirectory(database);
      const context = {
        actorKind: 'admin' as const,
        adminId: reader.adminId,
        sessionId: reader.sessionId,
      };
      const filters = {
        signedUpFrom: new Date(windowQuery.signed_up_from),
        signedUpTo: new Date(windowQuery.signed_up_to),
      };
      for (const [sort, labels] of Object.entries(expected())) {
        // The route takes 25, 50 or 100 a page; the store pages any size, so two and three rows
        // a page put a page boundary inside the NULL block and at its edge.
        for (const limit of [2, 3]) {
          const read = (cursor?: string) =>
            directory.list(context, reader.adminId, {
              query: { limit, sort, ...(cursor ? { cursor } : {}) },
              filters,
            });
          const pages = [await read()];
          while (pages.at(-1)!.next_cursor) pages.push(await read(pages.at(-1)!.next_cursor!));
          const forward = pages.flatMap((p) => p.items.map((item) => item.id));
          expect({ sort, limit, forward }).toEqual({ sort, limit, forward: idsOf(labels) });
          const back = [pages.at(-1)!.items.map((item) => item.id)];
          let at = pages.at(-1)!;
          while (at.prev_cursor) {
            at = await read(at.prev_cursor);
            back.unshift(at.items.map((item) => item.id));
          }
          expect({ sort, limit, back }).toEqual({
            sort,
            limit,
            back: pages.map((p) => p.items.map((item) => item.id)),
          });
        }
      }
    });

    test('a cursor of one sort is refused under another', async () => {
      const directory = createMemberDirectory(database);
      const context = { actorKind: 'admin' as const, adminId: reader.adminId };
      const filters = {
        signedUpFrom: new Date(windowQuery.signed_up_from),
        signedUpTo: new Date(windowQuery.signed_up_to),
      };
      const { next_cursor } = await directory.list(context, reader.adminId, {
        query: { limit: 5, sort: 'last_active_at:asc' },
        filters,
      });
      // That cursor sits in the NULL block (a never-active member).
      expect(next_cursor).not.toBeNull();
      const res = await app.request(
        `/admin/v1/members?${new URLSearchParams({ ...windowQuery, sort: 'nickname:asc', cursor: next_cursor! })}`,
        { headers: headers(reader) },
      );
      expect(res.status).toBe(422);
      const same = await app.request(
        `/admin/v1/members?${new URLSearchParams({ ...windowQuery, sort: 'last_active_at:asc', cursor: next_cursor! })}`,
        { headers: headers(reader) },
      );
      expect(same.status).toBe(200);
      const rest = ((await same.json()) as { items: { id: string }[] }).items.map((i) => i.id);
      expect(rest).toEqual(idsOf(expected()['last_active_at:asc']!).slice(5));
    });
  });

  test('a typed % or _ in the nickname search is a character, not a wildcard', async () => {
    const wildcard = await app.request(
      `/admin/v1/members?${new URLSearchParams({ q: `${PREFIX.toLowerCase()}za_c` })}`,
      { headers: headers(reader) },
    );
    expect(((await wildcard.json()) as { items: unknown[] }).items).toEqual([]);
    const percent = await app.request(
      `/admin/v1/members?${new URLSearchParams({ q: `${PREFIX.toLowerCase()}z%q` })}`,
      { headers: headers(reader) },
    );
    expect(((await percent.json()) as { items: unknown[] }).items).toEqual([]);
    const plain = await list(reader, { q: `${PREFIX.toLowerCase()}zab` });
    expect(ids(plain.body)).toEqual([made.like!.id]);
  });

  test('export: an erased member is 404 up front even within scope; a member erased before the approval makes it fail and queues nothing', async () => {
    expect(
      (await exportRequest(exporter, { member_ids: [made.erased!.id], reason: REASON })).status,
    ).toBe(404);
    // The up-front check alone refuses an erased member, before the executor's own check (rule 2).
    const directory = createMemberDirectory(database);
    expect(await directory.allInScope(exporter.adminId, 'users.export', [made.erased!.id])).toBe(
      false,
    );
    expect(await directory.allInScope(exporter.adminId, 'users.export', [made.lagos!.id])).toBe(
      true,
    );
    const victim = await makeMember('gone', { country: 'NG', cityId: 2 });
    const res = await exportRequest(exporter, {
      member_ids: [victim.id, made.abuja!.id],
      reason: REASON,
    });
    expect(res.status).toBe(202);
    const { approval_id } = (await res.json()) as { approval_id: string };
    await database.db.execute(sql`
      UPDATE users SET status = 'deleted', deleted_at = now() WHERE id = ${victim.id}::uuid`);
    const approved = await access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'member-directory-test' },
        adminId: decider.adminId,
        sessionId: decider.sessionId,
      },
      approval_id,
      null,
    );
    expect(approved).toMatchObject({ ok: false, code: 'not_found' });
    const [count] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_exports WHERE approval_id = ${approval_id}::uuid`);
    expect(Number(count!.n)).toBe(0);
  });

  test('the executor: a second execution of one approval queues no second export; scopeOf names a shared place only', async () => {
    const res = await exportRequest(exporter, { member_ids: [made.lagos!.id], reason: REASON });
    const { approval_id } = (await res.json()) as { approval_id: string };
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
    const again = await withAdminTx(database, (tx) =>
      memberExportExecutor.execute(tx, {
        approvalId: approval_id,
        targetId: null,
        change: { member_ids: [made.lagos!.id] },
        requestedBy: exporter.adminId,
        audit: () => Promise.resolve(undefined),
      }),
    );
    const [count] = await database.db.execute<{ id: string; n: number }>(sql`
      SELECT min(id::text) AS id, count(*)::int AS n FROM admin_exports WHERE approval_id = ${approval_id}::uuid`);
    expect(Number(count!.n)).toBe(1);
    expect(again.createdId).toBe(count!.id);
    const places = await withAdminTx(database, async (tx) => ({
      mixed: await memberExportExecutor.scopeOf!(tx, null, {
        member_ids: [made.lagos!.id, made.accra!.id],
      }),
      sameCountry: await memberExportExecutor.scopeOf!(tx, null, {
        member_ids: [made.lagos!.id, made.abuja!.id],
      }),
      one: await memberExportExecutor.scopeOf!(tx, null, { member_ids: [made.accra!.id] }),
    }));
    expect(places).toEqual({
      mixed: { country: null, city: null },
      sameCountry: { country: 'NG', city: null },
      one: { country: 'GH', city: '3' },
    });
  });

  test('P-1043 (TRX-819): a country-scoped users.export holder gets the link to their own A09 export while every member is in scope; outside it, 404 as for no export', async () => {
    /** An A09 export of `who`, ready as the build job leaves it, naming `memberIds`. */
    const readyExport = async (who: Who, memberIds: string[]) => {
      const [row] = await withAdminTx(
        database,
        (tx) =>
          tx.execute(sql`
            INSERT INTO admin_exports (requested_by, permission_key, module, kind, filters, format,
                                       status, storage_key, expires_at, row_count, bytes)
            VALUES (${who.adminId}::uuid, 'users.export', 'A09', 'members',
                    ${JSON.stringify({ member_ids: memberIds })}::text::jsonb, 'csv', 'ready',
                    ${`members/${crypto.randomUUID()}.csv`}, now() + interval '24 hours', 1, 10)
            RETURNING id::text AS id`) as unknown as Promise<{ id: string }[]>,
      );
      return row!.id;
    };
    const link = (who: Who, id: string) =>
      app.request(`/admin/v1/exports/${id}/download-link`, {
        method: 'POST',
        headers: headers(who),
      });
    const countOf = async (id: string) => {
      const [row] = (await database.db.execute(sql`
        SELECT download_count AS n FROM admin_exports WHERE id = ${id}::uuid`)) as unknown as {
        n: number;
      }[];
      return Number(row?.n);
    };

    // Ghana's exporter: an export of a Ghana member opens; the link lives 60 minutes at most.
    const own = await readyExport(ghanaExporter, [made.accra!.id]);
    const opened = await link(ghanaExporter, own);
    expect(opened.status).toBe(200);
    const body = (await opened.json()) as { url: string; expires_at: string };
    expect(new URL(body.url).searchParams.get('expires')).toBe('3600');
    expect(await countOf(own)).toBe(1);
    expect(await auditRows(ghanaExporter.adminId, 'member.export.download')).toHaveLength(1);

    // One member outside Ghana, or a malformed list: the same 404 an unknown export gets.
    const outside = await readyExport(ghanaExporter, [made.accra!.id, made.lagos!.id]);
    const malformed = await readyExport(ghanaExporter, ['not-a-uuid']);
    for (const id of [outside, malformed, crypto.randomUUID()]) {
      const res = await link(ghanaExporter, id);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ reason: 'not_found' });
    }
    expect(await countOf(outside)).toBe(0);
    expect(await countOf(malformed)).toBe(0);
    expect(await auditRows(ghanaExporter.adminId, 'member.export.download')).toHaveLength(1);

    // A global holder is unchanged: members of two countries open.
    const everywhere = await readyExport(exporter, [made.accra!.id, made.lagos!.id]);
    expect((await link(exporter, everywhere)).status).toBe(200);
  });
});

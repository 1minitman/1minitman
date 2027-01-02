import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, withMemberTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest, withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards, createMemberGuards } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createMemberSetupModule } from '../member-identity';
import {
  createAdminConsentReads,
  createMemberConsents,
  mountMemberConsentRoutes,
  postgresMemberConsentStore,
  privacyVersionFrom,
  type MemberConsents,
} from './index';

// MOD-16-API-02 on PostgreSQL (P-0592, TRX-377): plan §4.3 rules 9 and 10, each named in a test
// title, and the coordinator's rulings of 15 Dec 2026 on sensitive answers. The member side runs
// as app_api under row-level security (DATABASE_URL); A36 through the app as the admin API. Every
// member is made by this file and removed afterwards with its consent rows (owner login, triggers
// off, as legal-admin.integration.test.ts), its privacy requests and its answers; no seeded row,
// version or setting is changed (the SLA key only through withRemoteConfigForTest).

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
// Clean-up only: `consent_records` is append-only.
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && memberUrl && ownerUrl);

const DAY = 86_400_000;
const TWO_PART = /^\d+\.\d+$/;
const ORIGIN = { ip: '198.51.100.23', userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0' };

describe.skipIf(!ready)('consents and sensitive withdrawal on PostgreSQL (MOD-16-API-02)', () => {
  let database: Database;
  let member: Database;
  let access: AdminAccess;
  let consents: MemberConsents;
  let app: ReturnType<typeof createApp>;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const users: string[] = [];
  /** `consent_records.subject_pseudonym` of the pseudonymised row this file adds (0022). */
  const pseudonym = crypto.randomUUID();
  const started = new Date();

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let officer: Who;
  let bare: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'consents test' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (label: string, roleId?: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `consents.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Privacy Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      if (roleId) {
        await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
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
      INSERT INTO users (email, first_name, status, onboarding_step, onboarding_completed_at,
                         locale, country)
      VALUES (${`consents.${run}.${users.length}@example.test`}, 'Ada',
              ${status}::account_status_t, 10, now(), 'en', 'NG')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    users.push(row!.id);
    return row!.id;
  };

  /** A seeded option of a sensitive set (`options`), as a member's answer would name it. */
  const option = async (setKey: string, key: string) => {
    const [row] = (await database.db.execute(sql`
      SELECT id FROM options WHERE set_key = ${setKey} AND key = ${key}`)) as unknown as {
      id: number;
    }[];
    return row!.id;
  };

  // One call writes its rows in one transaction, so they share created_at, and a uuid_v7 id made
  // in the same millisecond does not keep the write order (P-0659). The kind breaks that tie, so
  // the rows of one call come back by kind and the order across calls is still asserted.
  const ledger = async (userId: string) =>
    (await database.db.execute(sql`
      SELECT kind::text AS kind, action::text AS action, version, screen_code,
             host(ip) AS ip, user_agent
        FROM consent_records WHERE user_id = ${userId}::uuid
       ORDER BY created_at, kind::text, id`)) as unknown as Record<string, unknown>[];

  const requests = async (userId: string) =>
    (await database.db.execute(sql`
      SELECT kind::text AS kind, field, status, source, due_at, created_at, public_ref, notes
        FROM privacy_requests WHERE user_id = ${userId}::uuid
       ORDER BY created_at`)) as unknown as Record<string, unknown>[];

  const call = (who: Who, path: string) =>
    app.request(`/admin/v1${path}`, {
      headers: { cookie: who.cookie, 'cf-connecting-ip': '203.0.113.9' },
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    member = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 2 });
    access = createAdminAccess({ appEnv: 'local', database });
    officer = await makeAdmin('officer', await role('dpo', ['privacy.requests']));
    bare = await makeAdmin('bare', await role('reader', ['users.read']));
    const setup = createMemberSetupModule({
      database: member,
      logger: createLogger('error'),
      appEnv: 'local',
    });
    consents = createMemberConsents({
      store: postgresMemberConsentStore(member),
      privacyVersion: privacyVersionFrom((kind, locale) => setup.readLegal(kind, locale)),
    });
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        privacyConsents: createAdminConsentReads(database),
      },
    });
  });

  afterAll(async () => {
    {
      const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE subject_pseudonym = ${pseudonym}::uuid`;
      });
      await owner.end();
    }
    if (users.length > 0) {
      const list = `{${users.join(',')}}`;
      const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${list}::uuid[])`;
      });
      await owner.end();
      await database.db.execute(
        sql`DELETE FROM privacy_requests WHERE user_id = ANY(${list}::uuid[])`,
      );
    }
    // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (users.length > 0) {
            await tx.execute(
              sql`DELETE FROM users WHERE id = ANY(${`{${users.join(',')}}`}::uuid[])`,
            );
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
    await Promise.all([database.close(), member.close()]);
  });

  test('rule 10: a withdrawal writes a withdrawn row and opens one erase_sensitive request (source app) due privacy.sla_days.erase_sensitive days later', async () => {
    const id = await addMember();
    const granted = await consents.setSensitive(id, { genotype: true, faith: true }, ORIGIN);
    expect(granted).toEqual({
      genotype: { granted: true, erase_by: null },
      faith: { granted: true, erase_by: null },
    });
    expect(await requests(id)).toEqual([]);

    // The adjustable threshold: a new withdrawal takes the value set now.
    const before = Date.now();
    const withdrawn = await withRemoteConfigForTest(
      { 'privacy.sla_days.erase_sensitive': 12 },
      () => consents.setSensitive(id, { genotype: false }, ORIGIN),
      ownerUrl,
    );
    const rows = await ledger(id);
    expect(rows.map((r) => [r.kind, r.action, r.screen_code])).toEqual([
      ['faith', 'granted', 'LG6'],
      ['genotype', 'granted', 'LG6'],
      ['genotype', 'withdrawn', 'LG6'],
    ]);
    for (const row of rows) {
      expect(row.version as string).toMatch(TWO_PART);
      expect(row.ip).toBe(ORIGIN.ip);
      expect(row.user_agent).toBe(ORIGIN.userAgent);
    }
    const [request, ...more] = await requests(id);
    expect(more).toEqual([]);
    expect(request).toMatchObject({
      kind: 'erase_sensitive',
      field: 'genotype',
      status: 'open',
      source: 'app',
      notes: null,
    });
    expect(request!.public_ref as string).toStartWith('PR-');
    const due = new Date(request!.due_at as string).getTime();
    expect(due).toBeGreaterThanOrEqual(before + 12 * DAY - 60_000);
    expect(due).toBeLessThanOrEqual(Date.now() + 12 * DAY + 60_000);
    expect(withdrawn).toEqual({
      genotype: { granted: false, erase_by: new Date(due).toISOString() },
      faith: { granted: true, erase_by: null },
    });
  });

  // P-1332 (TRX-1106): an address that is not one is stored as null, and the switch goes on.
  test('P-1332: PUT /me/privacy/sensitive with a malformed caller address answers 200 and stores no address', async () => {
    const id = await addMember();
    const routes = createRouter().basePath('/v1');
    routes.use('*', requestContext(createLogger('error')));
    routes.onError(errorHandler);
    routes.notFound(notFoundHandler);
    mountMemberConsentRoutes(routes, {
      guards: createMemberGuards({
        tokens: {
          verify: (token) =>
            Promise.resolve(
              token === 'good'
                ? { memberId: id, sessionId: crypto.randomUUID(), clientKind: 'app' as const }
                : null,
            ),
        },
        denyList: { isDenied: () => Promise.resolve(false) },
        recentAuth: { isRecent: () => Promise.resolve(true) },
        accountStatus: { statusOf: () => Promise.resolve('active') },
      }),
      consents,
    });
    // Five parts, then three: both pass the old character filter, and neither is an address.
    for (const [ip, body] of [
      ['198.51.100.23.1', { faith: true }],
      ['1.2.3', { faith: false }],
    ] as const) {
      const res = await routes.request('/v1/me/privacy/sensitive', {
        method: 'PUT',
        headers: {
          authorization: 'Bearer good',
          'content-type': 'application/json',
          'user-agent': ORIGIN.userAgent,
          'cf-connecting-ip': ip,
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
    }
    const rows = await ledger(id);
    expect(rows.map((r) => [r.kind, r.action, r.ip, r.user_agent])).toEqual([
      ['faith', 'granted', null, ORIGIN.userAgent],
      ['faith', 'withdrawn', null, ORIGIN.userAgent],
    ]);
  });

  // P-1485 (GAP-MOD16-73): LG6's marketing switch, behind the real guard with the account's real
  // status. A withdrawal is never refused by status; a grant needs active or restricted.
  test('P-1485: PUT /me/privacy/marketing grants and withdraws; a suspended member withdraws but cannot grant', async () => {
    const routesFor = (id: string) => {
      const routes = createRouter().basePath('/v1');
      routes.use('*', requestContext(createLogger('error')));
      routes.onError(errorHandler);
      routes.notFound(notFoundHandler);
      mountMemberConsentRoutes(routes, {
        guards: createMemberGuards({
          tokens: {
            verify: () =>
              Promise.resolve({
                memberId: id,
                sessionId: crypto.randomUUID(),
                clientKind: 'app' as const,
              }),
          },
          denyList: { isDenied: () => Promise.resolve(false) },
          recentAuth: { isRecent: () => Promise.resolve(true) },
          accountStatus: {
            statusOf: async () => {
              const [row] = (await database.db.execute(
                sql`SELECT status::text AS status FROM users WHERE id = ${id}::uuid`,
              )) as unknown as { status: 'active' | 'suspended' }[];
              return row?.status ?? null;
            },
          },
        }),
        consents,
      });
      return (marketing: unknown) =>
        routes.request('/v1/me/privacy/marketing', {
          method: 'PUT',
          headers: {
            authorization: 'Bearer good',
            'content-type': 'application/json',
            'user-agent': ORIGIN.userAgent,
            'cf-connecting-ip': ORIGIN.ip,
          },
          body: JSON.stringify({ marketing }),
        });
    };
    const current = async (id: string) =>
      (
        (await database.db.execute(sql`
          SELECT action::text AS action FROM v_current_consents
           WHERE user_id = ${id}::uuid AND kind = 'marketing'`)) as unknown as {
          action: string;
        }[]
      ).map((r) => r.action);

    // An active member: grant, the same grant again (nothing written), withdraw.
    const active = await addMember();
    const put = routesFor(active);
    for (const [wanted, granted] of [
      [true, true],
      [true, true],
      [false, false],
    ] as const) {
      const res = await put(wanted);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ granted });
    }
    const rows = await ledger(active);
    expect(rows.map((r) => [r.kind, r.action, r.screen_code, r.ip, r.user_agent])).toEqual([
      ['marketing', 'granted', 'LG6', ORIGIN.ip, ORIGIN.userAgent],
      ['marketing', 'withdrawn', 'LG6', ORIGIN.ip, ORIGIN.userAgent],
    ]);
    for (const row of rows) expect(row.version as string).toMatch(TWO_PART);
    expect(await current(active)).toEqual(['withdrawn']);
    expect((await put('yes')).status).toBe(422);

    // A member granted while active, then suspended: the withdrawal goes through, a grant is 403.
    const held = await addMember();
    expect((await routesFor(held)(true)).status).toBe(200);
    await database.db.execute(sql`UPDATE users SET status = 'suspended' WHERE id = ${held}::uuid`);
    const suspended = routesFor(held);
    const out = await suspended(false);
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ granted: false });
    expect(await current(held)).toEqual(['withdrawn']);
    const into = await suspended(true);
    expect(into.status).toBe(403);
    expect(((await into.json()) as { reason: string }).reason).toBe('suspended');
    expect((await ledger(held)).map((r) => r.action)).toEqual(['granted', 'withdrawn']);
    // Withdrawn already: a suspended member's repeat writes nothing and is not refused.
    expect((await suspended(false)).status).toBe(200);
    expect((await ledger(held)).map((r) => r.action)).toEqual(['granted', 'withdrawn']);
  });

  test('rule 10: a repeated switch writes nothing; a second withdrawal reuses the open request; a new grant keeps it', async () => {
    const id = await addMember();
    await consents.setSensitive(id, { faith: true }, ORIGIN);
    const first = await consents.setSensitive(id, { faith: false }, ORIGIN);
    // Already withdrawn, and never granted: nothing more is written.
    await consents.setSensitive(id, { faith: false, genotype: false }, ORIGIN);
    expect((await ledger(id)).map((r) => r.action)).toEqual(['granted', 'withdrawn']);
    const regranted = await consents.setSensitive(id, { faith: true }, ORIGIN);
    const again = await consents.setSensitive(id, { faith: false }, ORIGIN);
    expect((await ledger(id)).map((r) => r.action)).toEqual([
      'granted',
      'withdrawn',
      'granted',
      'withdrawn',
    ]);
    expect((await requests(id)).map((r) => [r.field, r.status])).toEqual([['faith', 'open']]);
    expect(regranted.faith).toEqual({ granted: true, erase_by: first.faith.erase_by });
    expect(again.faith.erase_by).toBe(first.faith.erase_by);
  });

  test('rule 10: a withdrawal reuses an erase_sensitive request already in progress, and answers its due date', async () => {
    const id = await addMember();
    await consents.setSensitive(id, { genotype: true }, ORIGIN);
    await consents.setSensitive(id, { genotype: false }, ORIGIN);
    // The DPO takes it up (admin API; the member cannot update it under 0184), with its own date.
    const due = new Date(Date.now() + 5 * DAY);
    await database.db.execute(sql`
      UPDATE privacy_requests SET status = 'in_progress', due_at = ${due.toISOString()}::timestamptz
       WHERE user_id = ${id}::uuid AND kind = 'erase_sensitive' AND field = 'genotype'`);
    await consents.setSensitive(id, { genotype: true }, ORIGIN);
    const again = await consents.setSensitive(id, { genotype: false }, ORIGIN);
    // `open` and `in_progress` are the pending states (`idx_privacy_due`, [SQL]).
    expect((await requests(id)).map((r) => [r.kind, r.field, r.status])).toEqual([
      ['erase_sensitive', 'genotype', 'in_progress'],
    ]);
    expect(again.genotype).toEqual({ granted: false, erase_by: due.toISOString() });
    expect((await consents.read(id, { limit: 25 })).current[0]).toMatchObject({
      kind: 'genotype',
      erase_by: due.toISOString(),
    });
  });

  test('rule 10: an open request of another kind with the same field is not reused', async () => {
    const id = await addMember();
    await consents.setSensitive(id, { faith: true }, ORIGIN);
    for (const kind of ['erase_account', 'access']) {
      await database.db.execute(sql`
        INSERT INTO privacy_requests (user_id, kind, field, due_at, source)
        VALUES (${id}::uuid, ${kind}::privacy_request_t, 'faith', now() + interval '2 days',
                'admin')`);
    }
    const withdrawn = await consents.setSensitive(id, { faith: false }, ORIGIN);
    const rows = await requests(id);
    expect(rows.map((r) => [r.kind, r.field, r.status, r.source]).sort()).toEqual([
      ['access', 'faith', 'open', 'admin'],
      ['erase_account', 'faith', 'open', 'admin'],
      ['erase_sensitive', 'faith', 'open', 'app'],
    ]);
    const own = rows.find((r) => r.kind === 'erase_sensitive')!;
    expect(withdrawn.faith.erase_by).toBe(new Date(own.due_at as string).toISOString());
    expect(new Date(own.due_at as string).getTime()).toBeGreaterThan(Date.now() + 2 * DAY);
  });

  test('rule 10: two devices withdrawing at once open one request (the account row is locked)', async () => {
    const id = await addMember();
    await consents.setSensitive(id, { genotype: true }, ORIGIN);
    await Promise.all([
      consents.setSensitive(id, { genotype: false }, ORIGIN),
      consents.setSensitive(id, { genotype: false }, ORIGIN),
    ]);
    expect((await ledger(id)).map((r) => r.action)).toEqual(['granted', 'withdrawn']);
    expect(await requests(id)).toHaveLength(1);
  });

  test('rule 9: the history lists every row, newest first, paged; the member cannot change or delete one', async () => {
    const id = await addMember();
    await consents.setSensitive(id, { genotype: true }, ORIGIN);
    await consents.setSensitive(id, { genotype: false }, ORIGIN);
    await consents.setSensitive(id, { faith: true }, ORIGIN);
    const first = await consents.read(id, { limit: 25 });
    expect(first.items.map((i) => [i.kind, i.action])).toEqual([
      ['faith', 'granted'],
      ['genotype', 'withdrawn'],
      ['genotype', 'granted'],
    ]);
    expect(first.has_more).toBe(false);
    const current = Object.fromEntries(first.current.map((c) => [c.kind, c]));
    expect(current.genotype).toMatchObject({ action: 'withdrawn' });
    expect(current.genotype!.erase_by).not.toBeNull();
    expect(current.faith).toMatchObject({ action: 'granted', erase_by: null });

    // Append-only: the member's login has neither UPDATE nor DELETE on the ledger.
    await expect(
      withMemberTx(member, id, (tx) =>
        tx.execute(sql`UPDATE consent_records SET version = '9.9' WHERE user_id = ${id}::uuid`),
      ),
    ).rejects.toThrow();
    await expect(
      withMemberTx(member, id, (tx) =>
        tx.execute(sql`DELETE FROM consent_records WHERE user_id = ${id}::uuid`),
      ),
    ).rejects.toThrow();
    expect(await ledger(id)).toHaveLength(3);
  });

  test('rule 9: row-level security: a member reads only their own consent rows', async () => {
    const mine = await addMember();
    const theirs = await addMember();
    await consents.setSensitive(theirs, { genotype: true }, ORIGIN);
    const read = await consents.read(mine, { limit: 25 });
    expect(read.items).toEqual([]);
    expect(read.current).toEqual([]);
  });

  test('A36 Consents: counts equal v_current_consents, the member with state and masked history, never an answer, nothing audited', async () => {
    const id = await addMember();
    await consents.setSensitive(id, { genotype: true, faith: true }, ORIGIN);
    // The member's answers, as MOD-04 would store them with consent given.
    const genotype = await option('genotype', 'ss');
    const faith = await option('faith', 'muslim');
    await database.db.execute(sql`
      INSERT INTO profile_answers (user_id, option_id, set_key)
      VALUES (${id}::uuid, ${genotype}, 'genotype'), (${id}::uuid, ${faith}, 'faith')`);
    await consents.setSensitive(id, { faith: false }, ORIGIN);

    const res = await call(officer, `/privacy/consents?user_id=${id}&limit=25`);
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as {
      aggregates: { kind: string; version: string; action: string; members: number }[];
      member: {
        user_id: string;
        current: { kind: string; action: string; erase_by: string | null }[];
        history: { items: Record<string, unknown>[] };
      };
    };
    expect(body.member.user_id).toBe(id);
    expect(body.member.current.map((c) => [c.kind, c.action])).toEqual([
      ['genotype', 'granted'],
      ['faith', 'withdrawn'],
    ]);
    expect(body.member.current.find((c) => c.kind === 'faith')!.erase_by).not.toBeNull();
    expect(body.member.history.items).toHaveLength(3);
    for (const item of body.member.history.items) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'action',
          'created_at',
          'document',
          'id',
          'ip',
          'kind',
          'screen_code',
          'user_agent',
          'version',
        ].sort(),
      );
      expect(item.ip).toBe('198.51.*.*');
    }
    // Consent state only (coordinator, 15 Dec 2026): no answer, option or address in the answer.
    expect(text).not.toContain(ORIGIN.ip);
    for (const word of ['"ss"', 'muslim', 'option', 'answer', 'opt.genotype', 'opt.faith']) {
      expect(text).not.toContain(word);
    }

    // The counts are v_current_consents' own, per kind, version and action.
    const counted = (await database.db.execute(sql`
      SELECT kind::text AS kind, version, action::text AS action, count(*)::int AS members
        FROM v_current_consents WHERE user_id IS NOT NULL AND kind = 'faith'
       GROUP BY kind, version, action ORDER BY kind, version, action`)) as unknown as {
      kind: string;
      version: string;
      action: string;
      members: number;
    }[];
    // A row pseudonymised by an onboarding purge (user_id NULL, subject_pseudonym set; 0022's
    // ck_consent_subject) is no member's current state: it is never counted.
    const ghostVersion = `7.${run}`;
    {
      const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      await owner`
        INSERT INTO consent_records (user_id, subject_pseudonym, kind, action, version, screen_code)
        VALUES (NULL, ${pseudonym}::uuid, 'faith', 'withdrawn', ${ghostVersion}, 'C5')`;
      await owner.end();
    }
    const faithOnly = await call(officer, '/privacy/consents?kind=faith');
    expect(faithOnly.status).toBe(200);
    const faithBody = await json(faithOnly);
    expect(faithBody.member).toBeNull();
    // Other files may add members between the two reads; this one's row is in both.
    const mineRow = counted.find((c) => c.action === 'withdrawn')!;
    const served = (faithBody.aggregates as typeof counted).find(
      (a) => a.version === mineRow.version && a.action === 'withdrawn',
    )!;
    expect(served.members).toBeGreaterThanOrEqual(1);
    expect((faithBody.aggregates as typeof counted).every((a) => a.kind === 'faith')).toBe(true);
    expect((faithBody.aggregates as typeof counted).some((a) => a.version === ghostVersion)).toBe(
      false,
    );

    // Nothing in the audit log: the read is not audited (plan §4.1) and the member's switches
    // are not admin writes; so no audit row can carry an answer either.
    const audited = await database.db
      .select({ action: adminAuditLog.action, after: adminAuditLog.after })
      .from(adminAuditLog)
      .where(
        and(
          sql`${adminAuditLog.createdAt} >= ${started.toISOString()}::timestamptz`,
          or(eq(adminAuditLog.adminId, officer.adminId), eq(adminAuditLog.targetId, id)),
        ),
      );
    expect(audited).toEqual([]);
    // The request opened for the erasure carries no answer either.
    expect((await requests(id)).map((r) => [r.field, r.notes])).toEqual([['faith', null]]);
  });

  test('A36 Consents: 403 without privacy.requests, 403 reauth_required without a fresh step-up, 404 for an unknown member', async () => {
    expect((await call(bare, '/privacy/consents')).status).toBe(403);
    expect((await call(officer, `/privacy/consents?user_id=${crypto.randomUUID()}`)).status).toBe(
      404,
    );
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date(Date.now() - DAY) })
        .where(eq(adminSessions.id, officer.sessionId)),
    );
    const stale = await call(officer, '/privacy/consents');
    expect(stale.status).toBe(403);
    expect(await json(stale)).toMatchObject({ reason: 'reauth_required' });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, officer.sessionId)),
    );
  });
});

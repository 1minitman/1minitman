import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database, type Tx } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { billingPort } from '../billing-adapters';
import {
  createSanctions,
  parseSanctionDurations,
  postgresMemberScope,
  postgresRestrictionReader,
  postgresSanctionOptions,
  postgresSanctionStore,
  type MemberSessionRevoker,
} from './index';
import type { BillingPort, SessionDenyList } from './application/member-actions-ports';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-05-API-05 on PostgreSQL: A11 restrict, suspend and lift (rules 9–12, 15; TRX-214). Every row
// is this run's own (its members and admins); rows the append-only ledger points at stay.

const url = process.env.ADMIN_DATABASE_URL;
/** The member pool: the guard's restriction reader runs as the member, under row-level security. */
const memberUrl = process.env.DATABASE_URL;
/** P-1284: the owner, for the web plans the billing tests need (fixtures and clean-up only). */
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

type Who = { adminId: string; cookie: string; sessionId: string };
type Json = Record<string, unknown>;

describe.skipIf(!url || !memberUrl || !ownerUrl)('A11 sanctions on PostgreSQL', () => {
  let database: Database;
  let memberDatabase: Database;
  let owner: postgres.Sql;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  /** P-1284: the same routes with MOD-10's BillingPort, as main.ts wires them. */
  let realApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  const denied: string[] = [];
  const signals: string[] = [];
  const billing: string[] = [];
  let lead: Who;
  let ghana: Who;
  let reader: Who;
  let banOnly: Who;
  let n = 0;

  const revoker: MemberSessionRevoker = {
    // MOD-03's `SessionTokens.revoke` in the caller's transaction, as main.ts wires it.
    revoke: async (tx: Tx, input) =>
      (
        await tx.execute<{ id: string }>(sql`
          UPDATE sessions SET revoked_at = now(), revoke_reason = ${input.reason}
           WHERE user_id = ${input.memberId}::uuid AND revoked_at IS NULL
          RETURNING id::text AS id`)
      ).map((row) => row.id),
  };
  const denyList: SessionDenyList = {
    deny: (ids) => {
      denied.push(...ids);
      return Promise.resolve();
    },
  };
  const fakeBilling: BillingPort = {
    applyCredit: () => Promise.resolve({ applied: false }),
    pauseWebSubscription: (id) => {
      billing.push(`pause:${id}`);
      return Promise.resolve();
    },
    resumeWebSubscription: (id) => {
      billing.push(`resume:${id}`);
      return Promise.resolve();
    },
    lostPaidDays: () => Promise.resolve(3),
    cancelWebSubscriptionAtPeriodEnd: () => Promise.resolve(),
  };

  const makeAdmin = async (
    label: string,
    scope: { kind: string; value?: string },
    permissions: readonly string[] = ['users.restrict', 'users.suspend'],
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_san_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A11 sanctions test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
      }
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Sanctions Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId: role!.id,
        scopeKind: scope.kind as 'global',
        ...(scope.value ? { scopeValue: scope.value } : {}),
      });
      await tx.insert(adminMfaFactors).values({
        adminId: user!.id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return user!.id;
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
    admins.push(adminId);
    const [session] = await database.db
      .select({ id: adminSessions.id })
      .from(adminSessions)
      .where(and(eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)));
    return {
      adminId,
      sessionId: session!.id,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  /** A member with a profile and two live sessions. */
  const member = async (country = 'NG') => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status)
      VALUES (${`san.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active')
      RETURNING id::text AS id`);
    const id = row!.id;
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${id}::uuid, ${`San${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    for (let s = 0; s < 2; s += 1) {
      await database.db.execute(sql`
        INSERT INTO sessions (user_id, auth_method, absolute_expires_at, client_kind)
        VALUES (${id}::uuid, 'password', now() + interval '30 days', 'app')`);
    }
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(id, country);
    members.push(id);
    return id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    memberDatabase = createDatabase({
      url: memberUrl ?? '',
      surface: 'member',
      appEnv: 'local',
      max: 2,
    });
    access = createAdminAccess({ appEnv: 'local', database });
    lead = await makeAdmin('lead', { kind: 'global' });
    ghana = await makeAdmin('ghana', { kind: 'country', value: 'GH' });
    reader = await makeAdmin('reader', { kind: 'global' }, ['users.read']);
    banOnly = await makeAdmin('banonly', { kind: 'global' }, ['users.ban']);
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const base = testAppDeps();
    const appWith = (billingAdapter: BillingPort) =>
      createApp({
        ...base,
        surfaces: {
          ...base.surfaces,
          auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
          adminAccess: { readMe: access.readMe },
          memberSanctions: createSanctions({
            store: postgresSanctionStore({ database, revoker }),
            scope: postgresMemberScope(database),
            durations: () => Promise.resolve({ restrict_hours: [24, 168], suspend_days: [7, 30] }),
            denyList,
            billing: billingAdapter,
            signal: {
              changed: (id, status) => {
                signals.push(`${id}:${status}`);
                return Promise.resolve();
              },
              entitlementsChanged: () => Promise.resolve(),
            },
          }),
          memberSanctionOptions: postgresSanctionOptions({
            database,
            scope: postgresMemberScope(database),
            durations: () => Promise.resolve({ restrict_hours: [24, 168], suspend_days: [7, 30] }),
          }),
        },
      });
    app = appWith(fakeBilling);
    realApp = appWith(billingPort(database, { requestedBy: 'MOD-05' }));
  });

  afterAll(async () => {
    // P-1284's web plans and their hand-offs, before the members (the owner's rows).
    await owner`DELETE FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ANY(${members}::text[])`;
    await owner`DELETE FROM billing_credits WHERE user_id = ANY(${members}::uuid[])`;
    await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${members}::uuid[])`;
    await owner`DELETE FROM subscriptions WHERE user_id = ANY(${members}::uuid[])`;
    await owner`DELETE FROM role_history WHERE user_id = ANY(${members}::uuid[])`;
    await owner.end();
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM notifications WHERE user_id = ANY(${ids})`);
          await tx.execute(sql`DELETE FROM billing_credits WHERE user_id = ANY(${ids})`);
          // `moderation_actions` is append-only (its trigger refuses even ON DELETE SET NULL), so a
          // member it points at stays, synthetic and unread.
          await tx.execute(sql`
            DELETE FROM users u WHERE u.id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)`);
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
      url,
    );
    await database.close();
    await memberDatabase.close();
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = (who: Who, path: string, body: unknown) =>
    app.request(`/admin/v1${path}`, {
      method: 'POST',
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'repeated money requests in chats';
  const statusOf = async (id: string) => {
    const [row] = await database.db.execute<{ status: string }>(sql`
      SELECT status::text AS status FROM users WHERE id = ${id}::uuid`);
    return row!.status;
  };
  const profileOf = async (id: string) => {
    const [row] = await database.db.execute<{
      is_hidden: boolean;
      hidden_reason: string | null;
    }>(sql`
      SELECT is_hidden, hidden_reason FROM profiles WHERE user_id = ${id}::uuid`);
    return row!;
  };
  const noticesOf = async (id: string) =>
    (
      await database.db.execute<{ template_code: string }>(sql`
        SELECT DISTINCT template_code FROM notifications WHERE user_id = ${id}::uuid
         ORDER BY template_code`)
    ).map((row) => row.template_code);
  const auditOf = async (id: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${id} ORDER BY id`)
    ).map((row) => row.action);
  const liveSessions = async (id: string) =>
    (
      await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM sessions WHERE user_id = ${id}::uuid AND revoked_at IS NULL`)
    )[0]!.n;

  test('restrict: the row, its ledger action, the status, N21 and one audit row; the guard reads the scope (rule 9)', async () => {
    const id = await member();
    const res = await call(lead, `/members/${id}/restrictions`, {
      scope: ['new_conversations', 'direct_specs'],
      reason_code: 'money_request',
      duration_hours: 24,
      reason,
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({
      member_id: id,
      kind: 'restricted',
      scope: ['new_conversations', 'direct_specs'],
      reason_code: 'money_request',
      member_message_key: 'sanction.money_request',
      lifted_at: null,
      account_status: 'restricted',
    });
    expect(await statusOf(id)).toBe('restricted');
    const [link] = await database.db.execute<{ action: string }>(sql`
      SELECT a.action::text AS action FROM account_restrictions r
        JOIN moderation_actions a ON a.id = r.action_id WHERE r.id = ${body.id as string}::uuid`);
    expect(link!.action).toBe('restrict');
    expect(await noticesOf(id)).toEqual(['N21']);
    expect(await auditOf(id)).toEqual(['member.restriction.create']);
    expect(signals).toContain(`${id}:restricted`);
    expect(await liveSessions(id)).toBe(2);
    expect(await postgresRestrictionReader(memberDatabase).liveRestriction(id)).toMatchObject({
      scope: ['new_conversations', 'direct_specs'],
    });
  });

  test("the guard's reader: only a live restriction counts, read as the member", async () => {
    const reader = postgresRestrictionReader(memberDatabase);
    const id = await member();
    expect(await reader.liveRestriction(id)).toBeNull();
    await call(lead, `/members/${id}/restrictions`, { reason_code: 'harassment', reason });
    expect((await reader.liveRestriction(id))?.scope).toHaveLength(5);
    // Past its end but not yet lifted by the expiry job: no longer live.
    await database.db.execute(sql`
      UPDATE account_restrictions SET starts_at = now() - interval '2 days',
                                      ends_at = now() - interval '1 day'
       WHERE user_id = ${id}::uuid`);
    expect(await reader.liveRestriction(id)).toBeNull();
  });

  test('one live restriction; an ended row the expiry job has not reached is closed, not refused', async () => {
    const id = await member();
    const first = await call(lead, `/members/${id}/restrictions`, {
      reason_code: 'harassment',
      reason,
    });
    expect(first.status).toBe(200);
    expect((await json(first)).scope).toHaveLength(5);
    const second = await call(lead, `/members/${id}/restrictions`, {
      reason_code: 'harassment',
      reason,
    });
    expect(second.status).toBe(409);
    await database.db.execute(sql`
      UPDATE account_restrictions SET starts_at = now() - interval '2 days',
                                      ends_at = now() - interval '1 day'
       WHERE user_id = ${id}::uuid`);
    expect(
      (await call(lead, `/members/${id}/restrictions`, { reason_code: 'harassment', reason }))
        .status,
    ).toBe(200);
  });

  test('reasons and durations are checked (rule 15); out of scope is 404', async () => {
    const id = await member();
    const refuse = async (body: Json) =>
      (await call(lead, `/members/${id}/restrictions`, { reason, ...body })).status;
    expect(await refuse({ reason_code: 'not_a_reason' })).toBe(422);
    // `no_breach` carries no message for the member.
    expect(await refuse({ reason_code: 'no_breach' })).toBe(422);
    expect(await refuse({ reason_code: 'harassment', duration_hours: 5 })).toBe(422);
    expect(await refuse({ reason_code: 'harassment', ends_at: '2020-01-01T00:00:00Z' })).toBe(422);
    expect(
      (await call(lead, `/members/${id}/suspensions`, { reason_code: 'harassment', reason }))
        .status,
    ).toBe(422);
    expect(
      (await call(ghana, `/members/${id}/restrictions`, { reason_code: 'harassment', reason }))
        .status,
    ).toBe(404);
    expect(await statusOf(id)).toBe('active');
    expect(await noticesOf(id)).toEqual([]);
  });

  test('rule 15: an under-18 reason is only a ban; restrict and suspend refuse the minor codes with 422', async () => {
    const id = await member();
    for (const reasonCode of ['minor', 'permanent_minor']) {
      for (const [path, extra] of [
        ['restrictions', {}],
        ['suspensions', { days: 7 }],
      ] as const) {
        const res = await call(lead, `/members/${id}/${path}`, {
          reason_code: reasonCode,
          reason,
          ...extra,
        });
        expect(res.status).toBe(422);
        const body = (await res.json()) as { errors?: { path: string; code: string }[] };
        expect(body.errors?.map((e) => `${e.path}/${e.code}`)).toEqual(['reason_code/not_allowed']);
      }
    }
    // A permanent suspension (no end) under the minor code is refused the same way.
    expect(
      (await call(lead, `/members/${id}/suspensions`, { reason_code: 'permanent_minor', reason }))
        .status,
    ).toBe(422);
    expect(await statusOf(id)).toBe('active');
    expect(await noticesOf(id)).toEqual([]);
  });

  const options = (who: Who, id: string) =>
    app.request(`/admin/v1/members/${id}/sanction-options`, {
      headers: { cookie: who.cookie, 'cf-connecting-ip': '203.0.113.9' },
    });

  test('sanction options (P-0695): the reasons with their allowed actions, the durations and the ladder suggestion; not audited', async () => {
    const id = await member();
    const before = await auditOf(id);
    const res = await options(lead, id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      reasons: {
        code: string;
        allowed_actions: string[];
        suggestion: unknown;
        member_message_key: string;
      }[];
      durations: unknown;
    };
    expect(body.durations).toEqual({ restrict_hours: [24, 168], suspend_days: [7, 30] });
    const byCode = new Map(body.reasons.map((reason) => [reason.code, reason]));
    expect(byCode.get('harassment')?.allowed_actions).toEqual(['restrict', 'suspend', 'ban']);
    // Rule 15 (P-0673): an under-18 reason is a ban only, decided by the server.
    expect(byCode.get('minor')?.allowed_actions).toEqual(['ban']);
    expect(byCode.get('permanent_minor')?.allowed_actions).toEqual(['ban']);
    // A reason with no member message cannot be used for a sanction.
    expect(byCode.has('no_breach')).toBe(false);
    for (const reason of body.reasons) expect(reason.member_message_key).toBeTruthy();
    // The seeded ladder bans for `minor` from the first time (AD-29).
    expect(byCode.get('minor')?.suggestion).toEqual({ step: { action: 'ban' }, prior: 0 });
    expect(await auditOf(id)).toEqual(before);
  });

  test('sanction options: outside the scope or unknown is 404; without any sanction permission 403', async () => {
    const id = await member();
    expect((await options(ghana, id)).status).toBe(404);
    expect((await options(lead, crypto.randomUUID())).status).toBe(404);
    const refused = await options(reader, id);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { reason: string }).reason).toBe('permission');
  });

  test('sanction options: any one sanction permission reads them; an admin holding only users.ban is answered 200', async () => {
    const id = await member();
    const res = await options(banOnly, id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reasons: { code: string }[] };
    expect(body.reasons.map((reason) => reason.code)).toContain('minor');
  });

  test('suspend: sessions ended, profile hidden, web billing paused, N36 (rule 11)', async () => {
    const id = await member();
    const res = await call(lead, `/members/${id}/suspensions`, {
      reason_code: 'harassment',
      days: 7,
      reason,
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ kind: 'suspended', account_status: 'suspended' });
    expect(await statusOf(id)).toBe('suspended');
    expect(await liveSessions(id)).toBe(0);
    const [revoked] = await database.db.execute<{ reasons: string[] }>(sql`
      SELECT array_agg(DISTINCT revoke_reason) AS reasons FROM sessions WHERE user_id = ${id}::uuid`);
    expect(revoked!.reasons).toEqual(['suspended']);
    expect(denied.length).toBeGreaterThanOrEqual(2);
    expect(await profileOf(id)).toEqual({ is_hidden: true, hidden_reason: 'suspended' });
    expect(billing).toContain(`pause:${id}`);
    expect(await noticesOf(id)).toEqual(['N36']);
    expect(await auditOf(id)).toEqual(['member.suspension.create']);
  });

  test('lift a suspension: status from what is still live, profile shown, billing resumed, lost days credited, N35 (rule 12)', async () => {
    const id = await member();
    await call(lead, `/members/${id}/restrictions`, { reason_code: 'harassment', reason });
    const suspended = await json(
      await call(lead, `/members/${id}/suspensions`, {
        reason_code: 'harassment',
        days: 30,
        reason,
      }),
    );
    const lifted = await call(lead, `/members/${id}/suspensions/${suspended.id as string}/lift`, {
      reason: 'the report was mistaken',
    });
    expect(lifted.status).toBe(200);
    // The restriction is still live, so the member is restricted, not active.
    expect(await json(lifted)).toMatchObject({
      account_status: 'restricted',
      paid_days_credited: 3,
    });
    expect(await statusOf(id)).toBe('restricted');
    expect(await profileOf(id)).toEqual({ is_hidden: false, hidden_reason: null });
    expect(billing).toContain(`resume:${id}`);
    const [credit] = await database.db.execute<{ days: number; reason: string }>(sql`
      SELECT days, reason FROM billing_credits WHERE user_id = ${id}::uuid`);
    expect(credit).toEqual({ days: 3, reason: 'suspension_overturned' });
    expect(await noticesOf(id)).toEqual(['N21', 'N35', 'N36']);
    expect(await auditOf(id)).toEqual([
      'member.restriction.create',
      'member.suspension.create',
      'member.suspension.lift',
    ]);
    const again = await call(lead, `/members/${id}/suspensions/${suspended.id as string}/lift`, {
      reason: 'the report was mistaken',
    });
    expect(again.status).toBe(409);
    expect(
      (
        await call(lead, `/members/${id}/restrictions/${suspended.id as string}/lift`, {
          reason: 'wrong kind of row',
        })
      ).status,
    ).toBe(404);
  });

  /**
   * P-1284: a live web (Flutterwave) or store Premium plan, its paid grant five days old, as
   * billing.sync leaves it (owner fixtures).
   */
  const plan = async (id: string, provider: 'flutterwave' | 'app_store' = 'flutterwave') => {
    const [price] = await owner<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = ${provider}::payment_provider_t
       ORDER BY pr.version DESC LIMIT 1`;
    const [sub] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${id}, 'premium', ${price!.id}, ${provider}::payment_provider_t,
              ${`p1284.${crypto.randomUUID()}`}, 'active', now() - interval '5 days',
              now() + interval '25 days')
      RETURNING id::text AS id`;
    await owner`
      SELECT grant_entitlement(${id}::uuid, 'subscription'::grant_source_t, ${sub!.id}::uuid,
                               'premium'::plan_t, now() - interval '5 days',
                               now() + interval '25 days', 'test'::text)`;
    return sub!.id;
  };
  const handOffs = async (id: string) =>
    (
      await owner<{ event: string; source: string; by: string }[]>`
        SELECT event_id AS event, payload ->> 'source' AS source,
               payload -> 'data' ->> 'requested_by' AS by
          FROM webhook_events
         WHERE provider = 'flutterwave' AND payload -> 'data' ->> 'member_id' = ${id}
         ORDER BY received_at, id`
    ).map((r) => ({ ...r }));

  test('P-1284 (GAP-MOD05-10): with MOD-10’s port a suspension pauses the web plan, and the lift resumes it and credits the paid days lost (rules 11, 12)', async () => {
    const id = await member();
    const sub = await plan(id);
    const suspended = await realApp.request(`/admin/v1/members/${id}/suspensions`, {
      method: 'POST',
      headers: {
        cookie: lead.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason_code: 'harassment', days: 7, reason }),
    });
    expect(suspended.status).toBe(200);
    const paused = await handOffs(id);
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({ source: 'pause', by: 'MOD-05' });
    expect(paused[0]!.event.startsWith(`pause:${sub}:`)).toBe(true);
    const lifted = await realApp.request(
      `/admin/v1/members/${id}/suspensions/${(await json(suspended)).id as string}/lift`,
      {
        method: 'POST',
        headers: {
          cookie: lead.cookie,
          'cf-connecting-ip': '203.0.113.9',
          'idempotency-key': crypto.randomUUID(),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason: 'the report was mistaken' }),
      },
    );
    expect(lifted.status).toBe(200);
    // The paid days lost are read from the member's paid grant: part of a day, so 1.
    expect(await json(lifted)).toMatchObject({ paid_days_credited: 1 });
    const after = await handOffs(id);
    expect(after.map((h) => h.source)).toEqual(['pause', 'resume']);
    expect(after[1]!.event.startsWith(`resume:${sub}:`)).toBe(true);
  });

  test('P-1284: a store plan keeps billing and a member with no plan has none: no hand-off, no lost days (AD-25)', async () => {
    const store = await member();
    await plan(store, 'app_store');
    const none = await member();
    for (const id of [store, none]) {
      const res = await realApp.request(`/admin/v1/members/${id}/suspensions`, {
        method: 'POST',
        headers: {
          cookie: lead.cookie,
          'cf-connecting-ip': '203.0.113.9',
          'idempotency-key': crypto.randomUUID(),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason_code: 'harassment', days: 7, reason }),
      });
      expect(res.status).toBe(200);
      expect(await handOffs(id)).toEqual([]);
    }
  });

  test('lift a restriction with credit days: back to active (rule 10)', async () => {
    const id = await member();
    const restricted = await json(
      await call(lead, `/members/${id}/restrictions`, { reason_code: 'harassment', reason }),
    );
    const res = await call(lead, `/members/${id}/restrictions/${restricted.id as string}/lift`, {
      credit_days: 2,
      reason: 'cleared on review',
    });
    expect(await json(res)).toMatchObject({ account_status: 'active', paid_days_credited: 2 });
    expect(await statusOf(id)).toBe('active');
    expect(await auditOf(id)).toEqual(['member.restriction.create', 'member.restriction.lift']);
  });

  // P-1069 (TRX-845; P-1068 survey): a lift locks the member and the restriction row before it
  // reads `lifted_at` (sanction-store.ts:285-308), and 0113's uq_credits_restriction_part backs the
  // credit. Two lifts of one restriction at the same moment: one lifts and credits, one is 409.
  test('two lifts of one restriction at once: one is 200 with its credit, the other 409; one billing_credits row (P-1069)', async () => {
    const id = await member();
    const restricted = await json(
      await call(lead, `/members/${id}/restrictions`, { reason_code: 'harassment', reason }),
    );
    const lift = () =>
      call(lead, `/members/${id}/restrictions/${restricted.id as string}/lift`, {
        credit_days: 2,
        reason: 'cleared on review',
      });
    const statuses = (await Promise.all([lift(), lift()])).map((res) => res.status);
    const credits = await database.db.execute<{ days: number }>(sql`
      SELECT days FROM billing_credits WHERE restriction_id = ${restricted.id as string}::uuid`);
    expect({ statuses: statuses.sort(), credits: [...credits] }).toEqual({
      statuses: [200, 409],
      credits: [{ days: 2 }],
    });
  });

  test('a suspension never takes over or lifts a hide it did not make', async () => {
    const id = await member();
    await database.db.execute(sql`
      UPDATE profiles SET is_hidden = true, hidden_reason = 'restricted' WHERE user_id = ${id}::uuid`);
    const suspended = await json(
      await call(lead, `/members/${id}/suspensions`, {
        reason_code: 'harassment',
        days: 7,
        reason,
      }),
    );
    expect(await profileOf(id)).toEqual({ is_hidden: true, hidden_reason: 'restricted' });
    await call(lead, `/members/${id}/suspensions/${suspended.id as string}/lift`, {
      credit_days: 1,
      reason: 'lifted early',
    });
    expect(await profileOf(id)).toEqual({ is_hidden: true, hidden_reason: 'restricted' });
  });

  test('lifting a suspension of a banned member keeps the profile hidden and the ban in force', async () => {
    const id = await member();
    const suspended = await json(
      await call(lead, `/members/${id}/suspensions`, {
        reason_code: 'harassment',
        days: 7,
        reason,
      }),
    );
    // A ban arrives meanwhile (MOD-05-API-06's path, written directly here).
    await database.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code)
      VALUES (${id}::uuid, 'banned', 'moderator', 'ban_evasion')`);
    await database.db.execute(sql`UPDATE users SET status = 'banned' WHERE id = ${id}::uuid`);
    const lifted = await call(lead, `/members/${id}/suspensions/${suspended.id as string}/lift`, {
      credit_days: 1,
      reason: 'lifted while banned',
    });
    expect(await json(lifted)).toMatchObject({ account_status: 'banned' });
    expect(await profileOf(id)).toEqual({ is_hidden: true, hidden_reason: 'suspended' });
  });

  test('suspend needs a fresh step-up; a banned account takes no new sanction', async () => {
    const id = await member();
    await database.db
      .update(adminSessions)
      .set({ reauthAt: new Date(Date.now() - 3_600_000) })
      .where(eq(adminSessions.id, lead.sessionId));
    const stale = await call(lead, `/members/${id}/suspensions`, {
      reason_code: 'harassment',
      days: 7,
      reason,
    });
    expect(stale.status).toBe(403);
    expect((await json(stale)).reason).toBe('reauth_required');
    await database.db
      .update(adminSessions)
      .set({ reauthAt: new Date() })
      .where(eq(adminSessions.id, lead.sessionId));
    await database.db.execute(sql`UPDATE users SET status = 'banned' WHERE id = ${id}::uuid`);
    expect(
      (await call(lead, `/members/${id}/restrictions`, { reason_code: 'harassment', reason }))
        .status,
    ).toBe(409);
  });

  test('a write that rolls back sends nothing: no N21 and no restriction', async () => {
    const id = await member();
    const store = postgresSanctionStore({ database, revoker });
    // An unknown permission makes the audit row, the last write, fail after the notice is queued.
    const broken = {
      context: {
        actorKind: 'admin' as const,
        adminId: lead.adminId,
        permissionKey: 'no.such.permission',
      },
      adminId: lead.adminId,
      permission: 'users.restrict',
    };
    await expect(
      store.create(
        'restricted',
        broken,
        id,
        { reasonCode: 'harassment', reason },
        parseSanctionDurations({}),
      ),
    ).rejects.toThrow();
    await Bun.sleep(200);
    expect(await noticesOf(id)).toEqual([]);
    const rows = await database.db.execute(sql`
      SELECT 1 FROM account_restrictions WHERE user_id = ${id}::uuid`);
    expect(rows).toHaveLength(0);
    expect(await statusOf(id)).toBe('active');
  });
});

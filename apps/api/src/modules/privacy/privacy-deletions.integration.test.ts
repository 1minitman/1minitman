import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, withMemberTx, type Database } from '@1minitman/db';
import { formatMediumDate } from '@1minitman/i18n';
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
import { RedisClient } from 'bun';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { generateKeyPairSync } from 'node:crypto';
import { createApp } from '../../app';
import {
  createAdminGuards,
  createMemberGuards,
  createRedisSessionDenyList,
  sessionDenyKey,
} from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { postgresAccountStatus } from '../member-identity/infrastructure/account-status';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from '../member-identity/infrastructure/token-access';
import {
  createSessionTokens,
  reauthKey,
  type SessionTokens,
  type TokenPair,
} from '../member-identity/infrastructure/token-sessions';
import {
  createAdminDeletionReads,
  createMemberDeletion,
  mountMemberDeletionRoutes,
  postgresMemberDeletionStore,
  registerPrivacyExecutors,
  type DeletionSessions,
} from './index';

// MOD-16-API-04 on PostgreSQL and Redis (P-0624, TRX-407): plan rules 13–17 and 20 and the
// coordinator's rulings of 16 Dec 2026, each named in a test title. The member routes run behind
// the real member guard as app_api (DATABASE_URL), with access tokens, the re-auth window and the
// deny list of the real token service; A36 and "Erase now" through the app on the admin login,
// with MOD-01's approval engine. Every member, subscription, hold and admin role is made here and
// removed afterwards; no seeded row or setting is changed.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(adminUrl && memberUrl && redisUrl);

const DAY = 86_400_000;
const NOTE = 'A synthetic note about the reason';

describe.skipIf(!ready)('member deletion, Keep and Erase now on PostgreSQL (MOD-16-API-04)', () => {
  let database: Database;
  let member: Database;
  let redis: RedisClient;
  let tokens: SessionTokens;
  let access: AdminAccess;
  let brokenAccess: AdminAccess;
  let adminApp: ReturnType<typeof createApp>;
  let memberApp: Router;
  let brokenApp: Router;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const users: string[] = [];
  const admins: string[] = [];
  const roleIds: string[] = [];
  const redisKeys = new Set<string>();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!;
  const accessTokens = createAccessTokens(keys, accessTokenIssuer('local'));

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let officer: Who;
  let holdsOfficer: Who;
  let requester: Who;
  let decider: Who;
  let bare: Who;

  // ---- fixtures ---------------------------------------------------------------------------------

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'deletion test' })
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
          email: `deletion.${label}.${run}@1minit.com`,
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
    // `privacy.requests` and `users.erase` ask for a fresh step-up ([SQL] seed): the session has one.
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

  /** A member with a profile, in `status`; the profile hidden for `hidden` when given. */
  const addMember = async (status = 'active', hidden?: string) => {
    const n = users.length;
    const [row] = (await database.db.execute(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, onboarding_completed_at,
                         locale, country)
      VALUES (${`deletion.${run}.${n}@example.test`}, 'Ada', ${status}::account_status_t, 10,
              now(), 'en', 'NG')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    const id = row!.id;
    users.push(id);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                            is_hidden, hidden_reason)
      VALUES (${id}::uuid, ${`Dl${letters}${'abcdefghijklmnopqrstuvwxyz'[n] ?? 'z'}`},
              DATE '1995-01-01', 'woman', 'men', 'long_term', ${hidden !== undefined},
              ${hidden ?? null})`);
    return id;
  };

  const signIn = (memberId: string) =>
    withMemberTx(member, memberId, (tx) =>
      tokens.startSession(tx, {
        memberId,
        authMethod: 'password',
        clientKind: 'app',
        ip: '192.0.2.10',
      }),
    ).then((pair) => {
      redisKeys.add(reauthKey(pair.sessionId)).add(sessionDenyKey(pair.sessionId));
      return pair;
    });

  /** A signed-in member whose session re-authenticated by `method` (`'1'`: a legacy window). */
  const reauthed = async (
    status = 'active',
    method: 'password' | 'email_code' | '1' = 'password',
  ) => {
    const id = await addMember(status);
    const pair = await signIn(id);
    if (method === '1') await redis.set(reauthKey(pair.sessionId), '1', 'EX', 300);
    else await tokens.openReauthWindow(pair.sessionId, method);
    return { id, pair };
  };

  const deletionRow = async (id: string) => {
    const [row] = (await database.db.execute(sql`
      SELECT status::text AS status, source, reauth_method, previous_status::text AS previous,
             store_cancel_warned AS warned, reasons, reason_note AS note, story_opt_in AS story,
             requested_at, scheduled_for, approval_id::text AS approval_id
        FROM account_deletions WHERE user_id = ${id}::uuid
       ORDER BY requested_at DESC LIMIT 1`)) as unknown as Record<string, unknown>[];
    return row;
  };
  const rowCount = async (id: string) =>
    Number(
      (
        (await database.db.execute(
          sql`SELECT count(*)::int AS n FROM account_deletions WHERE user_id = ${id}::uuid`,
        )) as unknown as { n: number }[]
      )[0]?.n,
    );
  const account = async (id: string) => {
    const [row] = (await database.db.execute(sql`
      SELECT u.status::text AS status, u.deletion_scheduled_for, p.is_hidden, p.hidden_reason
        FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = ${id}::uuid`)) as unknown as Record<
      string,
      unknown
    >[];
    return row!;
  };
  const sessionsOf = async (id: string) =>
    (await database.db.execute(sql`
      SELECT id::text AS id, revoked_at IS NOT NULL AS revoked, revoke_reason AS reason
        FROM sessions WHERE user_id = ${id}::uuid ORDER BY id`)) as unknown as {
      id: string;
      revoked: boolean;
      reason: string | null;
    }[];
  const n20 = async (id: string) =>
    (
      (await database.db.execute(sql`
        SELECT params FROM notifications
         WHERE user_id = ${id}::uuid AND template_code = 'N20'`)) as unknown as {
        params: Record<string, unknown>;
      }[]
    ).map((row) => row.params);

  /** The account signals the deletion service sent: member and status (P-0801). */
  const signals: [string, string][] = [];
  const memberRouter = (sessions: DeletionSessions) => {
    const guards = createMemberGuards({
      tokens: accessTokens,
      denyList: createRedisSessionDenyList(redis),
      recentAuth: tokens.recentAuth,
      accountStatus: postgresAccountStatus(member),
    });
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountMemberDeletionRoutes(v1, {
      guards,
      idempotency: createMemoryIdempotencyStore(),
      deletion: createMemberDeletion({
        store: postgresMemberDeletionStore(member, (tx, input) => tokens.revoke(tx, input)),
        sessions,
        logger: createLogger('error'),
        statusChanged: (memberId, status) => {
          signals.push([memberId, status]);
          return Promise.resolve();
        },
      }),
    });
    app.route('/', v1);
    return app as unknown as Router;
  };

  const ask = (
    pair: TokenPair,
    body: unknown = { reasons: ['met', 'cost'], reason_note: NOTE, story_opt_in: true },
    key = crypto.randomUUID(),
    app = memberApp,
  ) =>
    app.request('/v1/me/deletion', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${pair.accessToken}`,
        'idempotency-key': key,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const keep = (pair: TokenPair) =>
    memberApp.request('/v1/me/deletion', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${pair.accessToken}` },
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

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
  const REASON = 'Erasure confirmed by the DPO for the test';
  const eraseNow = (id: string, who = requester) =>
    call(who, 'POST', `/privacy/deletions/${id}/erase-now`, { reason: REASON });
  const approve = (approvalId: string, who = decider) =>
    access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'deletion-test' },
        adminId: who.adminId,
        sessionId: who.sessionId,
      },
      approvalId,
      null,
    );
  const audits = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(asc(adminAuditLog.id))
    ).map((row) => row.action);
  const hold = async (userId: string, status: 'live' | 'pending_approval') => {
    const [row] = (await database.db.execute(sql`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
      VALUES ('user', ${userId}::uuid, 'A synthetic hold for the test', ${officer.adminId}::uuid,
              now() + interval '30 days', ${status})
      RETURNING public_ref`)) as unknown as { public_ref: string }[];
    return row!.public_ref;
  };

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    member = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 4 });
    redis = new RedisClient(redisUrl!);
    tokens = createSessionTokens({ database: member, redis, access: accessTokens });
    access = createAdminAccess({ appEnv: 'local', database });
    registerPrivacyExecutors(access.approvalRegistry, {
      deny: (ids) => tokens.deny(ids),
      revoke: (tx, input) => tokens.revoke(tx, input),
    });
    // A second engine on the same database whose deny list is down, to approve with.
    brokenAccess = createAdminAccess({ appEnv: 'local', database });
    registerPrivacyExecutors(brokenAccess.approvalRegistry, {
      deny: () => Promise.reject(new Error('redis down')),
      revoke: (tx, input) => tokens.revoke(tx, input),
    });
    officer = await makeAdmin('officer', await role('dpo', ['privacy.requests']));
    holdsOfficer = await makeAdmin(
      'holds',
      await role('holds', ['privacy.requests', 'privacy.legal_holds']),
    );
    requester = await makeAdmin('requester', await role('eraser', ['users.erase']));
    decider = await makeAdmin(
      'decider',
      await role('decider', ['approvals.decide', 'users.erase']),
    );
    bare = await makeAdmin('bare', await role('reader', ['users.read']));
    memberApp = memberRouter(tokens);
    brokenApp = memberRouter({
      reauthMethod: (id) => tokens.reauthMethod(id),
      deny: () => Promise.reject(new Error('redis down')),
    });
    const base = testAppDeps();
    adminApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        privacyDeletions: createAdminDeletionReads(database),
      },
    });
  });

  afterAll(async () => {
    if (redisKeys.size > 0) await redis.del(...redisKeys);
    redis.close();
    const ids = `{${users.join(',')}}`;
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (users.length > 0) {
            await tx.execute(sql`DELETE FROM legal_holds WHERE scope_id = ANY(${ids}::uuid[])`);
            await tx.execute(sql`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`);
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
    await Promise.all([database.close(), member.close()]);
  });

  // ---- member ---------------------------------------------------------------------------------

  test('rules 13–15: scheduled for day 14 with the method and the previous status; deletion_pending, profile hidden', async () => {
    const { id, pair } = await reauthed('restricted');
    const res = await ask(pair);
    expect(res.status).toBe(201);
    const { scheduled_for } = await json(res);
    const row = await deletionRow(id);
    expect(row).toMatchObject({
      status: 'scheduled',
      source: 'member',
      reauth_method: 'password',
      previous: 'restricted',
      warned: false,
      reasons: ['met', 'cost'],
      note: NOTE,
      story: true,
    });
    const requested = new Date(row!.requested_at as string).getTime();
    const due = new Date(row!.scheduled_for as string).getTime();
    expect(due - requested).toBe(14 * DAY);
    expect(new Date(scheduled_for as string).getTime()).toBe(due);
    const state = await account(id);
    expect(state).toMatchObject({
      status: 'deletion_pending',
      is_hidden: true,
      hidden_reason: 'deletion_pending',
    });
    expect(new Date(state.deletion_scheduled_for as string).getTime()).toBe(due);
  });

  test('rule 14: every session is revoked as deletion and deny-listed; N20 is queued once with the date', async () => {
    const { id, pair } = await reauthed();
    const other = await signIn(id);
    const res = await ask(pair);
    expect(res.status).toBe(201);
    const { scheduled_for } = await json(res);
    const sessions = await sessionsOf(id);
    expect(sessions.map((s) => [s.revoked, s.reason])).toEqual([
      [true, 'deletion'],
      [true, 'deletion'],
    ]);
    for (const sessionId of [pair.sessionId, other.sessionId]) {
      expect(await redis.exists(sessionDenyKey(sessionId))).toBe(true);
    }
    // P-1083: a medium date in the member's locale and zone (en, the profile's Africa/Lagos).
    expect(await n20(id)).toEqual([
      { date: formatMediumDate(new Date(scheduled_for as string), 'en', 'Africa/Lagos') },
    ]);
    // The revoked session is refused at once.
    expect((await keep(pair)).status).toBe(401);
  });

  test("rule 14 (P-1083): N20's date is a medium date in the member's locale and time zone", async () => {
    const { id, pair } = await reauthed();
    await database.db.execute(sql`UPDATE users SET locale = 'fr' WHERE id = ${id}::uuid`);
    await database.db.execute(
      sql`UPDATE profiles SET timezone = 'America/New_York' WHERE user_id = ${id}::uuid`,
    );
    const res = await ask(pair);
    expect(res.status).toBe(201);
    const { scheduled_for } = await json(res);
    const [{ date }] = (await n20(id)) as [{ date: string }];
    expect(date).toBe(
      formatMediumDate(new Date(scheduled_for as string), 'fr', 'America/New_York'),
    );
    // The month as a word, never all-numeric, and never the instant itself.
    expect(date).toMatch(/^\d{1,2} \p{L}+\.? \d{4}$/u);
  });

  test('rule 16: store_cancel_warned for an active or grace App Store subscription, not a cancelled one', async () => {
    // Coordinator ruling, 16 Dec 2026: a cancelled store subscription will not renew, so no warning.
    for (const [status, warned] of [
      ['active', true],
      ['grace', true],
      ['cancelled', false],
    ] as const) {
      const { id, pair } = await reauthed();
      await database.db.execute(sql`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   status, current_period_start, current_period_end, grace_ends_at,
                                   cancelled_at)
        SELECT ${id}::uuid, 'premium', pr.id, 'app_store', ${`test-${run}-${id}`},
               ${status}::subscription_status_t, now(), now() + interval '30 days',
               CASE WHEN ${status} = 'grace' THEN now() + interval '3 days' END,
               CASE WHEN ${status} = 'cancelled' THEN now() END
          FROM prices pr JOIN products p ON p.id = pr.product_id
         WHERE p.code = 'premium_monthly' AND pr.provider = 'app_store'
         ORDER BY pr.version DESC LIMIT 1`);
      expect((await ask(pair)).status).toBe(201);
      expect(await deletionRow(id)).toMatchObject({ warned });
    }
  });

  test('rule 15: a second request is 409 deletion_state, also two at once (one row)', async () => {
    const { id, pair } = await reauthed();
    const both = await Promise.all([ask(pair), ask(pair)]);
    // The request ends the caller's sessions. Since P-1395 the guard reads that revoke from the
    // database, so the other request either reaches the definer (409) or, when the first has
    // already committed, is refused as a signed-out session (401). Either way one row.
    const [first, other] = both.map((r) => r.status).sort();
    expect(first).toBe(201);
    expect([401, 409]).toContain(other!);
    expect(await rowCount(id)).toBe(1);
    // A later request with a new key from a new session: refused by the definer (deletion_pending).
    const again = await signIn(id);
    await tokens.openReauthWindow(again.sessionId, 'password');
    const res = await ask(again);
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ reason: 'deletion_state' });
  });

  test('rule 13: no re-auth is 403; a legacy window with no method is reauth_required; an e-mail code is recorded', async () => {
    const plain = await addMember();
    const noWindow = await signIn(plain);
    const refused = await ask(noWindow);
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ reason: 'reauth_required' });
    const legacy = await reauthed('active', '1');
    const old = await ask(legacy.pair);
    expect(old.status).toBe(403);
    expect(await json(old)).toMatchObject({ reason: 'reauth_required' });
    expect(await rowCount(legacy.id)).toBe(0);
    const code = await reauthed('active', 'email_code');
    expect((await ask(code.pair)).status).toBe(201);
    expect(await deletionRow(code.id)).toMatchObject({ reauth_method: 'email_code' });
  });

  test('P-1399: the deny list down after the commit: the request still schedules, and the database refuses the ended session', async () => {
    const { id, pair } = await reauthed();
    const res = await ask(pair, undefined, undefined, brokenApp);
    expect(res.status).toBe(201);
    expect(await rowCount(id)).toBe(1);
    expect(await account(id)).toMatchObject({ status: 'deletion_pending', is_hidden: true });
    expect((await sessionsOf(id)).every((s) => s.revoked)).toBe(true);
    expect(await n20(id)).toHaveLength(1);
    // Never on the deny list; the guard's database read refuses the token all the same.
    expect(await redis.exists(sessionDenyKey(pair.sessionId))).toBe(false);
    const again = await ask(pair);
    expect(again.status).toBe(401);
    expect(await json(again)).toMatchObject({ reason: 'session_expired' });
  });

  test('the idempotent replay answers the first result and writes nothing more', async () => {
    const { id, pair } = await reauthed();
    const key = crypto.randomUUID();
    const first = await ask(pair, undefined, key);
    expect(first.status).toBe(201);
    const firstBody = await json(first);
    // The first request ended every session: the member signs in again and resends.
    const again = await signIn(id);
    await tokens.openReauthWindow(again.sessionId, 'password');
    const replay = await ask(again, undefined, key);
    expect(replay.status).toBe(201);
    expect(await json(replay)).toEqual(firstBody);
    expect(await rowCount(id)).toBe(1);
    expect(await n20(id)).toHaveLength(1);
    // A new key from the deletion_pending member is the definer's 409 deletion_state.
    const fresh = await ask(again);
    expect(fresh.status).toBe(409);
    expect(await json(fresh)).toMatchObject({ reason: 'deletion_state' });
    expect(await rowCount(id)).toBe(1);
  });

  test('suspended and banned members are 409 deletion_state (they ask through a privacy request)', async () => {
    for (const status of ['suspended', 'banned']) {
      const { id, pair } = await reauthed(status);
      const res = await ask(pair);
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({ reason: 'deletion_state' });
      expect(await rowCount(id)).toBe(0);
    }
  });

  test('rule 17: Keep restores the status and the profile, and the account signal names it; a profile hidden for another reason stays hidden', async () => {
    for (const [status, hidden] of [
      ['active', undefined],
      ['restricted', 'restricted'],
    ] as const) {
      const id = await addMember(status, hidden);
      const pair = await signIn(id);
      await tokens.openReauthWindow(pair.sessionId, 'password');
      expect((await ask(pair)).status).toBe(201);
      // AS5 after signing in again during the grace.
      const back = await signIn(id);
      const res = await keep(back);
      expect(res.status).toBe(204);
      expect(await deletionRow(id)).toMatchObject({ status: 'cancelled' });
      // P-0801 (GAP-MOD16-33): the account signal names the status after each change.
      expect(signals.filter(([m]) => m === id)).toEqual([
        [id, 'deletion_pending'],
        [id, status],
      ]);
      expect(await account(id)).toEqual({
        status,
        deletion_scheduled_for: null,
        is_hidden: hidden !== undefined,
        hidden_reason: hidden ?? null,
      });
    }
  });

  test('rule 17: Keep with nothing scheduled, or after execution, is 409 deletion_state', async () => {
    const { pair } = await reauthed();
    const none = await keep(pair);
    expect(none.status).toBe(409);
    expect(await json(none)).toMatchObject({ reason: 'deletion_state' });
    const done = await reauthed();
    expect((await ask(done.pair)).status).toBe(201);
    await database.db.execute(sql`
      UPDATE account_deletions SET status = 'executed', executed_at = now()
       WHERE user_id = ${done.id}::uuid AND status = 'scheduled'`);
    const after = await keep(await signIn(done.id));
    expect(after.status).toBe(409);
    expect(await json(after)).toMatchObject({ reason: 'deletion_state' });
  });

  // ---- admin ----------------------------------------------------------------------------------

  test('erase now: 403 without users.erase', async () => {
    const id = await addMember();
    const res = await eraseNow(id, officer);
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ reason: 'permission' });
    expect((await eraseNow(id, bare)).status).toBe(403);
  });

  test('erase now: requested, refused to the requester, approved by a second admin; the member is due now and both audit rows are written', async () => {
    const id = await addMember('restricted');
    const live = [await signIn(id), await signIn(id)];
    const asked = await eraseNow(id);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    // Nothing changes until the approval.
    expect(await rowCount(id)).toBe(0);
    expect(await approve(approvalId, requester)).toMatchObject({
      ok: false,
      code: 'approval_self',
    });
    expect(await approve(approvalId)).toMatchObject({ ok: true });
    const row = await deletionRow(id);
    expect(row).toMatchObject({
      status: 'scheduled',
      source: 'admin_erase',
      reauth_method: null,
      previous: 'restricted',
      approval_id: approvalId,
    });
    expect(new Date(row!.scheduled_for as string).getTime()).toBeLessThanOrEqual(Date.now());
    expect(await account(id)).toMatchObject({
      status: 'deletion_pending',
      is_hidden: true,
      hidden_reason: 'deletion_pending',
    });
    // Rule 14 (coordinator ruling, 16 Dec 2026): every session revoked as deletion and deny-listed.
    expect((await sessionsOf(id)).map((x) => [x.revoked, x.reason])).toEqual([
      [true, 'deletion'],
      [true, 'deletion'],
    ]);
    for (const pair of live) expect(await redis.exists(sessionDenyKey(pair.sessionId))).toBe(true);
    // No N20 for a console erasure (GAP-MOD16-36).
    expect(await n20(id)).toEqual([]);
    // The approval's own rows (approval.approve, approval.execute) name the approval.
    expect(await audits(id)).toEqual(['privacy.erase_now.request', 'privacy.erase_now']);
  });

  test("erase now of a member's own scheduled deletion: due now as admin_erase, and Keep can no longer cancel it", async () => {
    const { id, pair } = await reauthed();
    expect((await ask(pair)).status).toBe(201);
    const asked = await eraseNow(id);
    expect(asked.status).toBe(202);
    expect(await approve((await json(asked)).approval_id as string)).toMatchObject({ ok: true });
    expect(await rowCount(id)).toBe(1);
    expect(await deletionRow(id)).toMatchObject({
      status: 'scheduled',
      source: 'admin_erase',
      reauth_method: null,
      previous: 'active',
    });
    const res = await keep(await signIn(id));
    expect(res.status).toBe(409);
  });

  test('GAP-MOD16-62: erase now keeps the face fingerprint of an account under a live ban, and of a deletion scheduled while banned; not otherwise', async () => {
    const keepOf = async (id: string) => {
      const [row] = (await database.db.execute(sql`
        SELECT keep_face_fingerprint AS keep FROM account_deletions WHERE user_id = ${id}::uuid
         ORDER BY requested_at DESC LIMIT 1`)) as unknown as { keep: boolean }[];
      return row?.keep;
    };
    const ban = (id: string) =>
      database.db.execute(sql`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code)
        VALUES (${id}::uuid, 'banned', 'moderator', 'harassment')`);
    const erase = async (id: string) => {
      const asked = await eraseNow(id);
      expect(asked.status).toBe(202);
      expect(await approve((await json(asked)).approval_id as string)).toMatchObject({ ok: true });
    };
    // A new row: kept under a live ban, not for a member never banned.
    const banned = await addMember('banned');
    await ban(banned);
    await erase(banned);
    expect(await keepOf(banned)).toBe(true);
    const plain = await addMember('restricted');
    await erase(plain);
    expect(await keepOf(plain)).toBe(false);
    // A scheduled row (here written as the privacy request writes it for a banned member) keeps
    // its true through erase now, which never clears it.
    const pending = await addMember('active');
    await database.db.execute(sql`
      INSERT INTO account_deletions (user_id, reauth_method, status, requested_at, scheduled_for,
                                     source, previous_status, keep_face_fingerprint)
      VALUES (${pending}::uuid, NULL, 'scheduled', now(), now() + interval '14 days',
              'privacy_request', 'banned', true)`);
    await database.db.execute(sql`
      UPDATE users SET status = 'deletion_pending', deletion_scheduled_for = now() + interval '14 days'
       WHERE id = ${pending}::uuid`);
    await erase(pending);
    expect(await keepOf(pending)).toBe(true);
  });

  test('rule 20: a held member is refused 409 illegal_state, live or pending, and a hold placed after the request refuses the approval', async () => {
    for (const status of ['live', 'pending_approval'] as const) {
      const id = await addMember();
      await hold(id, status);
      const res = await eraseNow(id);
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({ reason: 'illegal_state' });
    }
    const late = await addMember();
    const asked = await eraseNow(late);
    expect(asked.status).toBe(202);
    await hold(late, 'pending_approval');
    expect(await approve((await json(asked)).approval_id as string)).toMatchObject({
      ok: false,
      code: 'illegal_state',
    });
    expect(await rowCount(late)).toBe(0);
    expect(await account(late)).toMatchObject({ status: 'active', is_hidden: false });
  });

  test('P-1399: erase now with the deny list down: the approval runs, the sessions are revoked and the database refuses them', async () => {
    const id = await addMember();
    const pair = await signIn(id);
    const asked = await eraseNow(id);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    const done = await brokenAccess.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'deletion-test' },
        adminId: decider.adminId,
        sessionId: decider.sessionId,
      },
      approvalId,
      null,
    );
    expect(done).toMatchObject({ ok: true });
    expect(await rowCount(id)).toBe(1);
    expect(await account(id)).toMatchObject({ status: 'deletion_pending', is_hidden: true });
    expect(await sessionsOf(id)).toEqual([
      { id: pair.sessionId, revoked: true, reason: 'deletion' },
    ]);
    expect((await audits(id)).includes('privacy.erase_now')).toBe(true);
    expect(await redis.exists(sessionDenyKey(pair.sessionId))).toBe(false);
    const refused = await ask(pair);
    expect(refused.status).toBe(401);
  });

  test('erase now: an expired approval is not decided and nothing changes', async () => {
    const id = await addMember();
    const asked = await eraseNow(id);
    const approvalId = (await json(asked)).approval_id as string;
    await database.db.execute(sql`
      UPDATE admin_approvals SET expires_at = now() - interval '1 minute'
       WHERE id = ${approvalId}::uuid`);
    expect(await approve(approvalId)).toMatchObject({ ok: false, code: 'not_pending' });
    expect(await rowCount(id)).toBe(0);
  });

  // P-1406 (TRX-1181; coordinator, 1 Jan 2027): an erasure is complete only once its objects are
  // gone. A36 shows, live, the member's storage objects still listed for deletion (u/ and e/ keys):
  // "rows erased, object deletes pending" until the retry clears them.
  test('P-1406: A36 reports the member’s objects still pending deletion, live, and 0 once they go', async () => {
    const { id, pair } = await reauthed();
    expect((await ask(pair)).status).toBe(201);
    const other = await reauthed();
    const keys = [
      `u/${id}/${crypto.randomUUID()}/card.avif`,
      `e/${id}/${crypto.randomUUID()}`,
      // Another member's object is not this member's.
      `u/${other.id}/${crypto.randomUUID()}`,
    ];
    const pendingOf = async () => {
      const res = await call(officer, 'GET', '/privacy/deletions?status=scheduled&limit=100');
      expect(res.status).toBe(200);
      const page = (await res.json()) as { items: Record<string, unknown>[] };
      return page.items.find((item) => item.user_id === id)?.objects_pending;
    };
    try {
      expect(await pendingOf()).toBe(0);
      for (const [i, key] of keys.entries()) {
        await database.db.execute(sql`
          INSERT INTO media_object_deletions (bucket, storage_key, source)
          VALUES (${i === 1 ? 'evidence_originals' : 'variants'}, ${key}, 'media_purge')`);
      }
      expect(await pendingOf()).toBe(2);
      await database.db.execute(
        sql`DELETE FROM media_object_deletions WHERE storage_key = ${keys[0]!}`,
      );
      expect(await pendingOf()).toBe(1);
    } finally {
      await database.db.execute(sql`
        DELETE FROM media_object_deletions WHERE storage_key = ANY (${`{${keys.join(',')}}`}::text[])`);
    }
    expect(await pendingOf()).toBe(0);
  });

  test('A36 Deletions: hold state for privacy.requests; the hold reference only with privacy.legal_holds (ruling Q7)', async () => {
    const { id, pair } = await reauthed();
    expect((await ask(pair)).status).toBe(201);
    const ref = await hold(id, 'live');
    const find = async (who: Who) => {
      const res = await call(who, 'GET', '/privacy/deletions?status=scheduled&limit=100');
      expect(res.status).toBe(200);
      const page = (await res.json()) as { items: Record<string, unknown>[] };
      return page.items.find((item) => item.user_id === id);
    };
    const plain = await find(officer);
    expect(plain).toMatchObject({ status: 'scheduled', source: 'member', has_legal_hold: true });
    expect(plain).not.toHaveProperty('legal_hold_ref');
    expect(plain).not.toHaveProperty('reason_note');
    const full = await find(holdsOfficer);
    expect(full).toMatchObject({ has_legal_hold: true, legal_hold_ref: ref });
    expect((await call(bare, 'GET', '/privacy/deletions')).status).toBe(403);

    // A hold still awaiting approval holds as much as a live one (has_legal_hold): the list shows
    // it, and its reference, when it is the member's only hold.
    const pendingOnly = await reauthed();
    expect((await ask(pendingOnly.pair)).status).toBe(201);
    const pendingRef = await hold(pendingOnly.id, 'pending_approval');
    const findPending = async (who: Who) => {
      const res = await call(who, 'GET', '/privacy/deletions?status=scheduled&limit=100');
      const page = (await res.json()) as { items: Record<string, unknown>[] };
      return page.items.find((item) => item.user_id === pendingOnly.id);
    };
    expect(await findPending(officer)).toMatchObject({ has_legal_hold: true });
    expect(await findPending(holdsOfficer)).toMatchObject({
      has_legal_hold: true,
      legal_hold_ref: pendingRef,
    });
  });
});

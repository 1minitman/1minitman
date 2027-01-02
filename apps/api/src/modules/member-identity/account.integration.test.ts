import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import postgres from 'postgres';
import {
  createEntitlementResolver,
  ENTITLEMENT_CACHE_SECONDS,
  entitlementCacheKey,
} from '@1minitman/entitlements';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { generateKeyPairSync } from 'node:crypto';
import {
  createMemberGuards,
  createRedisSessionDenyList,
  sessionDenyKey,
} from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { mountAccountRoutes, type AccountRoutesDeps } from './http/account-routes';
import {
  createAccountRepository,
  postgresEntitlementSource,
  INCOGNITO_UPSELL,
  PROFILE_PRIVACY_DEFAULTS,
  redisEntitlementCache,
  SETTINGS_DEFAULTS,
} from './infrastructure/account-repository';
import { postgresAccountStatus } from './infrastructure/account-status';
import { createSignOut } from './infrastructure/sign-out';
import { meSessionsDeleteOthersRoute } from '@1minitman/contracts/routes';
import { expectContract } from '../../surfaces/contract-response.test-support';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from './infrastructure/token-access';
import {
  createSessionTokens,
  type SessionTokens,
  type TokenPair,
} from './infrastructure/token-sessions';

// MOD-03-API-08 on PostgreSQL and Redis (GAP-MOD03-22, TRX-144): the account routes behind the
// real member guard, with access tokens from the token service. Members made here are removed.
const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !redisUrl)(
  'the member account routes on PostgreSQL and Redis (MOD-03-API-08)',
  () => {
    let database: Database;
    let admin: Database;
    let redis: RedisClient;
    let tokens: SessionTokens;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const keys = accessTokenKeysFromEnv({
      JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    })!;
    const access = createAccessTokens(keys, accessTokenIssuer('local'));

    const appWith = (deps: Omit<AccountRoutesDeps, 'guards'>, recent = false) => {
      const guards = createMemberGuards({
        tokens: access,
        denyList: createRedisSessionDenyList(redis),
        recentAuth: { isRecent: () => Promise.resolve(recent) },
        accountStatus: postgresAccountStatus(database),
      });
      const app = createRouter();
      app.use('*', requestContext(createLogger('error')));
      app.onError(errorHandler);
      app.notFound(notFoundHandler);
      const v1 = createRouter().basePath('/v1') as Router;
      mountAccountRoutes(v1, { ...deps, guards });
      app.route('/', v1);
      return app;
    };
    let app: ReturnType<typeof appWith>;
    const fullDeps = () => ({
      repository: createAccountRepository(database),
      entitlements: createEntitlementResolver({
        source: postgresEntitlementSource(database),
        cache: redisEntitlementCache(redis),
      }),
      signOut: createSignOut({ database, tokens }),
    });

    const call = (pair: TokenPair, method: string, path: string, body?: unknown, target = app) =>
      target.request(`/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${pair.accessToken}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

    let n = 0;
    const newMember = async (deletionPending = false) => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO users (email, first_name, last_name, status, onboarding_step,
                           deletion_scheduled_for)
        VALUES (${`account.${run}.${n}@example.test`}, 'Synthetic', 'Member',
                ${deletionPending ? 'deletion_pending' : 'active'}::account_status_t, 10,
                ${deletionPending ? sql`now() + interval '30 days'` : sql`NULL`})
        RETURNING id::text AS id`);
      return row!.id;
    };
    const signIn = async (memberId: string, deviceId: string | null = null) =>
      withMemberTx(database, memberId, (tx) =>
        tokens.startSession(tx, {
          clientKind: 'app',
          memberId,
          authMethod: 'password',
          deviceId,
          ip: '192.0.2.10',
          city: 'Lagos',
        }),
      );
    const sessionRow = async (id: string) => {
      const [row] = await admin.db.execute<{ revoked: boolean; reason: string | null }>(sql`
        SELECT revoked_at IS NOT NULL AS revoked, revoke_reason AS reason
          FROM sessions WHERE id = ${id}::uuid`);
      return row!;
    };

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
      redis = new RedisClient(redisUrl!);
      tokens = createSessionTokens({ database, redis, access });
      app = appWith(fullDeps());
    });

    afterAll(async () => {
      await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`account.${run}.%`}`);
      redis.close();
      await database.close();
      await admin.close();
    });

    test('GET /v1/me: identity fields; deletion date only while deletion is pending', async () => {
      const id = await newMember();
      const pair = await signIn(id);
      const res = await call(pair, 'GET', '/me');
      // The media slots carry short-lived signed URLs (P-0407): never cached.
      expect(res.headers.get('cache-control')).toBe('no-store');
      const me = await json(res);
      expect(me).toEqual({
        id,
        email: `account.${run}.${n}@example.test`,
        email_verified_at: null,
        first_name: 'Synthetic',
        last_name: 'Member',
        status: 'active',
        role: 'BASIC',
        plan: 'free',
        is_verified: false,
        onboarding_step: 10,
        onboarding_completed_at: null,
        locale: 'en',
        country: null,
        // MOD-04-API-01's blocks: empty while no profile service is wired here.
        profile: null,
        media: [],
        prompts: { count: 0, positions: [] },
        upgrade_progress: { premium: [], gold: [] },
        // MOD-07's D2 status (GAP-MOD07-41): online and no note while no status reader is wired.
        presence_pref: 'online',
        status_note: null,
        // P-0882 (TRX-035): the tab badges' counts, all zero while no counter is wired.
        unread: { chats: 0, likes: 0, activity: 0, requests: 0 },
      });
      const pendingId = await newMember(true);
      const pending = await json(await call(await signIn(pendingId), 'GET', '/me'));
      expect(pending.status).toBe('deletion_pending');
      expect(typeof pending.deletion_scheduled_for).toBe('string');
      // A member deleted meanwhile is no longer signed in.
      await admin.db.execute(sql`UPDATE users SET status = 'deleted' WHERE id = ${id}::uuid`);
      expect((await call(pair, 'GET', '/me')).status).toBe(401);
      expect((await app.request('/v1/me')).status).toBe(401);
    });

    test('GAP-MOD07-41: GET /v1/me carries the D2 status the status reader gives for this member', async () => {
      const id = await newMember();
      const asked: string[] = [];
      const withStatus = appWith({
        ...fullDeps(),
        status: {
          own: (memberId) => {
            asked.push(memberId);
            return Promise.resolve({ presence_pref: 'dnd', status_note: 'At the gym' });
          },
        },
      });
      const me = await json(await call(await signIn(id), 'GET', '/me', undefined, withStatus));
      expect(me).toMatchObject({ id, presence_pref: 'dnd', status_note: 'At the gym' });
      expect(asked).toEqual([id]);
    });

    test('P-0882 (TRX-035): GET /v1/me carries the unread counts the counter gives for this member', async () => {
      const id = await newMember();
      const asked: string[] = [];
      const withUnread = appWith({
        ...fullDeps(),
        unread: {
          counts: (memberId) => {
            asked.push(memberId);
            return Promise.resolve({ chats: 2, likes: 12, activity: 3, requests: 1 });
          },
        },
      });
      const me = await json(await call(await signIn(id), 'GET', '/me', undefined, withUnread));
      expect(me).toMatchObject({ id, unread: { chats: 2, likes: 12, activity: 3, requests: 1 } });
      expect(asked).toEqual([id]);
    });

    test('GAP-MOD03-75: /me and signing out take every status but deleted; the rest the default', async () => {
      const refusals = {
        onboarding: [409, 'onboarding_incomplete'],
        suspended: [403, 'suspended'],
        banned: [403, 'suspended'],
        deletion_pending: [409, 'deletion_state'],
      } as const;
      for (const [status, [code, reason]] of Object.entries(refusals)) {
        const id = await newMember();
        const pair = await signIn(id);
        const other = await signIn(id);
        await admin.db.execute(sql`
          UPDATE users SET status = ${status}::account_status_t,
                 deletion_scheduled_for = ${status === 'deletion_pending' ? sql`now() + interval '30 days'` : sql`NULL`}
           WHERE id = ${id}::uuid`);
        expect((await json(await call(pair, 'GET', '/me'))).status).toBe(status);
        expect((await call(pair, 'GET', '/me/sessions')).status).toBe(200);
        expect((await call(pair, 'DELETE', `/me/sessions/${other.sessionId}`)).status).toBe(204);
        for (const path of ['/me/entitlements', '/me/settings']) {
          const refused = await call(pair, 'GET', path);
          expect([status, refused.status]).toEqual([status, code]);
          expect((await json(refused)).reason).toBe(reason);
        }
        expect((await call(pair, 'POST', '/auth/logout-others')).status).toBe(204);
        expect((await call(pair, 'POST', '/auth/logout')).status).toBe(204);
      }
    });

    test('GET /v1/me/entitlements: the seeded BASIC row, cached in ent:{id} for 10 minutes', async () => {
      const id = await newMember();
      const pair = await signIn(id);
      const res = await call(pair, 'GET', '/me/entitlements');
      expect(res.status).toBe(200);
      const body = await json(res);
      const seeded = await admin.db.execute<{ key: string; value: unknown }>(sql`
        SELECT entitlement_key AS key, value FROM role_entitlements WHERE role = 'BASIC'`);
      expect(body).toEqual({
        role: 'BASIC',
        plan: 'free',
        is_verified: false,
        is_restricted: false,
        entitlements: Object.fromEntries(seeded.map((row) => [row.key, row.value])),
      });
      const ttl = await redis.ttl(entitlementCacheKey(id));
      expect(ttl).toBeGreaterThan(ENTITLEMENT_CACHE_SECONDS - 10);
      expect(ttl).toBeLessThanOrEqual(ENTITLEMENT_CACHE_SECONDS);
      // The second read is the cache's: a changed cached record is what comes back.
      const cached = JSON.parse((await redis.get(entitlementCacheKey(id)))!) as Record<
        string,
        unknown
      >;
      await redis.set(entitlementCacheKey(id), JSON.stringify({ ...cached, isRestricted: true }));
      expect((await json(await call(pair, 'GET', '/me/entitlements'))).is_restricted).toBe(true);
      await redis.del(entitlementCacheKey(id));
    });

    test('MOD-10 rule 18: a matrix change is visible on the very next request, cache warm', async () => {
      const id = await newMember();
      const pair = await signIn(id);
      const key = 'discovery.specs_per_day';
      const first = await json(await call(pair, 'GET', '/me/entitlements'));
      expect(await redis.get(entitlementCacheKey(id))).not.toBeNull();
      const before = (first.entitlements as Record<string, unknown>)[key];
      const changed = typeof before === 'number' ? before + 1 : 1;
      // As A21 would (the admin login): one statement on role_entitlements raises the version.
      await admin.db.execute(sql`
        UPDATE role_entitlements SET value = ${JSON.stringify(changed)}::jsonb
         WHERE role = 'BASIC' AND entitlement_key = ${key}`);
      try {
        const next = await json(await call(pair, 'GET', '/me/entitlements'));
        expect((next.entitlements as Record<string, unknown>)[key]).toBe(changed);
      } finally {
        await admin.db.execute(sql`
          UPDATE role_entitlements SET value = ${JSON.stringify(before)}::jsonb
           WHERE role = 'BASIC' AND entitlement_key = ${key}`);
        await redis.del(entitlementCacheKey(id));
      }
    });

    test('GET /v1/me/entitlements: each role answers its own seeded row, BASIC to SUPER', async () => {
      // The view reads the role and plan cached on users (refresh_member_role writes them from
      // verification, badge review and grants); each member here carries one role's cached pair.
      const roles = [
        ['BASIC', 'free', false],
        ['PENDING_REVIEW', 'free', false],
        ['ACTIVE', 'free', true],
        ['CLASSIC', 'premium', true],
        ['SUPER', 'gold', true],
      ] as const;
      const maps = new Set<string>();
      for (const [role, plan, verified] of roles) {
        const id = await newMember();
        // As the owner: since 0115 the app logins no longer set a role (MOD-10 rule 4).
        // TODO(P-0507 merge-up): setMemberRoleForTest from @1minitman/db/test-support (P-0509).
        const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
          max: 1,
          onnotice: () => {},
        });
        try {
          await owner`
            UPDATE users SET is_verified = ${verified}, verified_at = ${verified ? new Date() : null},
                             role = ${role}::member_role_t, plan = ${plan}::plan_t
             WHERE id = ${id}::uuid`;
        } finally {
          await owner.end();
        }
        const pair = await signIn(id);
        const res = await call(pair, 'GET', '/me/entitlements');
        expect(res.status).toBe(200);
        const seeded = await admin.db.execute<{ key: string; value: unknown }>(sql`
          SELECT entitlement_key AS key, value FROM role_entitlements
           WHERE role = ${role}::member_role_t`);
        expect(seeded.length).toBeGreaterThan(0);
        const entitlements = Object.fromEntries(seeded.map((row) => [row.key, row.value]));
        expect(await json(res)).toEqual({
          role,
          plan,
          is_verified: verified,
          is_restricted: false,
          entitlements,
        });
        maps.add(JSON.stringify(entitlements));
        await redis.del(entitlementCacheKey(id));
      }
      // The five roles do not all share one map: the answer follows the role.
      expect(maps.size).toBeGreaterThan(1);
    });

    test('GET /v1/me/entitlements: is_restricted follows an open restriction in the view', async () => {
      const restriction = (id: string, open: 'open' | 'lifted' | 'ended') =>
        admin.db.execute(sql`
          INSERT INTO account_restrictions (user_id, kind, source, reason_code, starts_at,
                                            ends_at, lifted_at)
          VALUES (${id}::uuid, 'restricted', 'moderator', 'synthetic_test',
                  now() - interval '2 days',
                  ${open === 'ended' ? sql`now() - interval '1 day'` : sql`NULL`},
                  ${open === 'lifted' ? sql`now() - interval '1 day'` : sql`NULL`})`);
      for (const [state, restricted] of [
        ['open', true],
        ['lifted', false],
        ['ended', false],
      ] as const) {
        const id = await newMember();
        await restriction(id, state);
        const pair = await signIn(id);
        const res = await call(pair, 'GET', '/me/entitlements');
        expect(res.status).toBe(200);
        expect((await json(res)).is_restricted).toBe(restricted);
        await redis.del(entitlementCacheKey(id));
      }
    });

    test('a cache that never answers falls back to the database', async () => {
      const id = await newMember();
      const pair = await signIn(id);
      const stuck = {
        get: () => new Promise<string | null>(() => {}),
        set: () => new Promise<'OK'>(() => {}),
      };
      const slow = appWith({
        entitlements: createEntitlementResolver({
          source: postgresEntitlementSource(database),
          cache: redisEntitlementCache(stuck as never, 20),
        }),
      });
      const res = await call(pair, 'GET', '/me/entitlements', undefined, slow);
      expect(res.status).toBe(200);
      expect((await json(res)).role).toBe('BASIC');
    });

    test('settings: the column defaults, a partial PUT, the language on users', async () => {
      const id = await newMember();
      const pair = await signIn(id);
      const defaults = await admin.db.execute<{ name: string; value: string | null }>(sql`
        SELECT column_name AS name, column_default AS value FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'user_settings'`);
      const byName = Object.fromEntries(defaults.map((row) => [row.name, row.value]));
      for (const [field, value] of Object.entries(SETTINGS_DEFAULTS)) {
        // A text default is the enum's (theme_t; intro_time_t since P-1276).
        const type = field === 'intro_time' ? 'intro_time_t' : 'theme_t';
        const expected =
          value === null ? null : typeof value === 'string' ? `'${value}'::${type}` : String(value);
        expect(byName[field] ?? null).toBe(expected);
      }
      expect(await json(await call(pair, 'GET', '/me/settings'))).toEqual({
        ...SETTINGS_DEFAULTS,
        ...PROFILE_PRIVACY_DEFAULTS,
        locale: 'en',
        coach_tips_done_at: null,
        // P-1441: not paused.
        paused: false,
        paused_at: null,
      });
      const put = await call(pair, 'PUT', '/me/settings', {
        theme: 'dark',
        reduce_motion: true,
        locale: 'fr',
      });
      expect(put.status).toBe(200);
      expect(await json(put)).toEqual({
        ...SETTINGS_DEFAULTS,
        ...PROFILE_PRIVACY_DEFAULTS,
        theme: 'dark',
        reduce_motion: true,
        locale: 'fr',
        coach_tips_done_at: null,
        paused: false,
        paused_at: null,
      });
      const again = await json(
        await call(pair, 'PUT', '/me/settings', { reduce_motion: null, data_saver: true }),
      );
      expect(again).toMatchObject({
        theme: 'dark',
        reduce_motion: null,
        data_saver: true,
        locale: 'fr',
      });
      expect((await json(await call(pair, 'PUT', '/me/settings', { locale: 'pcm' }))).locale).toBe(
        'pcm',
      );
      expect((await call(pair, 'PUT', '/me/settings', {})).status).toBe(422);
      expect((await call(pair, 'PUT', '/me/settings', { theme: 'oled' })).status).toBe(422);
      // P-1276 (TRX-1050): the 1-Minute Intro length, one of three.
      for (const time of ['extended', 'untimed', 'standard'] as const) {
        expect(
          (await json(await call(pair, 'PUT', '/me/settings', { intro_time: time }))).intro_time,
        ).toBe(time);
      }
      expect((await call(pair, 'PUT', '/me/settings', { intro_time: 'slow' })).status).toBe(422);
      expect((await call(pair, 'PUT', '/me/settings', { quiet_hours_start: '22:00' })).status).toBe(
        422,
      );
    });

    test('P-1034: D17 distance and Incognito: no profile 409, Incognito 403 below Gold, Gold sets it', async () => {
      const id = await newMember();
      const pair = await signIn(id);
      const early = await call(pair, 'PUT', '/me/settings', { show_distance: false });
      expect(early.status).toBe(409);
      expect((await json(early)).reason).toBe('illegal_state');
      await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${id}::uuid, 'Privacy', DATE '1995-01-01', 'man', 'women', 'long_term')`);
      const refused = await call(pair, 'PUT', '/me/settings', { incognito: true, theme: 'dark' });
      expect(refused.status).toBe(403);
      expect(await json(refused)).toMatchObject({
        reason: 'entitlement',
        entitlement: 'discovery.incognito',
        upsell: INCOGNITO_UPSELL,
      });
      // Nothing of the refused change was saved.
      expect(await json(await call(pair, 'GET', '/me/settings'))).toMatchObject({
        theme: SETTINGS_DEFAULTS.theme,
        incognito: false,
      });
      expect(
        await json(await call(pair, 'PUT', '/me/settings', { show_distance: false })),
      ).toMatchObject({ show_distance: false, incognito: false });
      // A Gold member (a role is written only by refresh_member_role(), so one is made Gold).
      n += 1;
      const [gold] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO users (email, first_name, status, onboarding_step, role, is_verified, verified_at)
        VALUES (${`account.${run}.${n}@example.test`}, 'Synthetic', 'active', 10, 'SUPER', true, now())
        RETURNING id::text AS id`);
      await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${gold!.id}::uuid, 'Golden', DATE '1995-01-01', 'man', 'women', 'long_term')`);
      const goldPair = await signIn(gold!.id);
      expect(
        await json(await call(goldPair, 'PUT', '/me/settings', { incognito: true })),
      ).toMatchObject({ show_distance: true, incognito: true });
    });

    test('P-1441 (TRX-1216): the pause through settings: no profile 409; paused, then resumed; is_hidden untouched, so a resume never un-hides', async () => {
      const id = await newMember();
      const pair = await signIn(id);
      const early = await call(pair, 'PUT', '/me/settings', { paused: true });
      expect(early.status).toBe(409);
      expect((await json(early)).reason).toBe('illegal_state');
      await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${id}::uuid, 'Pausing', DATE '1995-01-01', 'man', 'women', 'long_term')`);
      expect(await json(await call(pair, 'GET', '/me/settings'))).toMatchObject({
        paused: false,
        paused_at: null,
      });
      const paused = await json(await call(pair, 'PUT', '/me/settings', { paused: true }));
      expect(paused.paused).toBe(true);
      expect(typeof paused.paused_at).toBe('string');
      // Hidden by an admin meanwhile: resuming leaves that hide in place.
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = true, hidden_reason = 'member_break' WHERE user_id = ${id}::uuid`,
      );
      expect(await json(await call(pair, 'PUT', '/me/settings', { paused: false }))).toMatchObject({
        paused: false,
        paused_at: null,
      });
      const [row] = await admin.db.execute<{ is_hidden: boolean }>(
        sql`SELECT is_hidden FROM profiles WHERE user_id = ${id}::uuid`,
      );
      expect(row!.is_hidden).toBe(true);
    });

    test('P-1030: a save that changes show_active_status runs the after-save step once, after the commit; an unchanged or absent one never', async () => {
      const id = await newMember();
      const pair = await signIn(id);
      const seen: unknown[] = [];
      const withHook = appWith({
        ...fullDeps(),
        activeStatusSaved: async (memberId, shown) => {
          // After the commit: the saved value is already what another connection reads.
          const [row] = await admin.db.execute<{ shown: boolean }>(sql`
            SELECT show_active_status AS shown FROM user_settings WHERE user_id = ${memberId}::uuid`);
          seen.push([memberId, shown, row?.shown]);
        },
      });
      const put = (body: unknown) => call(pair, 'PUT', '/me/settings', body, withHook);
      expect((await put({ theme: 'dark' })).status).toBe(200);
      expect((await put({ show_active_status: true })).status).toBe(200);
      expect(seen).toEqual([]);
      const off = await put({ show_active_status: false });
      expect(off.status).toBe(200);
      expect((await json(off)).show_active_status).toBe(false);
      expect(seen).toEqual([[id, false, false]]);
      expect((await put({ show_active_status: false, data_saver: true })).status).toBe(200);
      expect((await put({ show_active_status: true })).status).toBe(200);
      expect(seen).toEqual([
        [id, false, false],
        [id, true, true],
      ]);
    });

    test("settings: C8's coach is recorded once, by the server's clock, and never cleared (TRX-196)", async () => {
      const id = await newMember();
      const pair = await signIn(id);
      // A member with no settings row yet: the row is made with only the coach's time.
      const first = await json(await call(pair, 'PUT', '/me/settings', { coach_tips_done: true }));
      const at = first.coach_tips_done_at as string;
      expect(typeof at).toBe('string');
      expect(first).toMatchObject(SETTINGS_DEFAULTS);
      const [row] = await admin.db.execute<{ db: string }>(sql`
        SELECT coach_tips_done_at::text AS db FROM user_settings WHERE user_id = ${id}::uuid`);
      expect(new Date(row!.db).toISOString()).toBe(at);
      // A repeat alone changes nothing, not even the row's updated_at.
      const stamp = async () =>
        (
          await admin.db.execute<{ updated: string }>(sql`
            SELECT updated_at::text AS updated FROM user_settings WHERE user_id = ${id}::uuid`)
        )[0]!.updated;
      const before = await stamp();
      const repeat = await json(await call(pair, 'PUT', '/me/settings', { coach_tips_done: true }));
      expect(repeat.coach_tips_done_at).toBe(at);
      expect(await stamp()).toBe(before);
      // A repeat, alone or with another field, keeps the first time.
      const again = await json(
        await call(pair, 'PUT', '/me/settings', { coach_tips_done: true, theme: 'light' }),
      );
      expect(again).toMatchObject({ theme: 'light', coach_tips_done_at: at });
      // Only `true`; the time is the server's.
      for (const body of [
        { coach_tips_done: false },
        { coach_tips_done_at: '2020-01-01T00:00:00.000Z' },
        { coach_tips_done_at: null },
      ]) {
        expect((await call(pair, 'PUT', '/me/settings', body)).status).toBe(422);
      }
      expect((await json(await call(pair, 'GET', '/me/settings'))).coach_tips_done_at).toBe(at);
    });

    test('sessions: live ones, most recent first, this one marked, no IP address', async () => {
      const id = await newMember();
      const [device] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform, model)
        VALUES (${id}::uuid, sha256(${run}::bytea), 'android', 'Pixel')
        RETURNING id::text AS id`);
      const older = await signIn(id);
      const current = await signIn(id, device!.id);
      const ended = await signIn(id);
      await admin.db.execute(sql`
        UPDATE sessions SET absolute_expires_at = now() - interval '1 minute',
                            created_at = now() - interval '2 minutes'
         WHERE id = ${ended.sessionId}::uuid`);
      await admin.db.execute(sql`
        UPDATE sessions SET last_used_at = now() - interval '1 hour'
         WHERE id = ${older.sessionId}::uuid`);
      const body = await json(await call(current, 'GET', '/me/sessions'));
      const items = body.items as Record<string, unknown>[];
      expect(items.map((item) => item.id)).toEqual([current.sessionId, older.sessionId]);
      expect(items[0]).toMatchObject({
        auth_method: 'password',
        city: 'Lagos',
        device: { platform: 'android', model: 'Pixel' },
        current: true,
      });
      expect(items[1]).toMatchObject({ device: null, current: false });
      expect(JSON.stringify(body)).not.toContain('192.0.2.10');
    });

    test('DELETE /v1/me/sessions/{id}: denied, then revoked; 404 for another or an ended one', async () => {
      const id = await newMember();
      const me = await signIn(id);
      const other = await signIn(id);
      const stranger = await signIn(await newMember());
      expect((await call(me, 'DELETE', `/me/sessions/${other.sessionId}`)).status).toBe(204);
      expect(await sessionRow(other.sessionId)).toEqual({ revoked: true, reason: 'sign_out' });
      expect(await redis.exists(sessionDenyKey(other.sessionId))).toBe(true);
      expect((await call(other, 'GET', '/me')).status).toBe(401);
      expect((await call(me, 'DELETE', `/me/sessions/${other.sessionId}`)).status).toBe(404);
      expect((await call(me, 'DELETE', `/me/sessions/${stranger.sessionId}`)).status).toBe(404);
      expect(await sessionRow(stranger.sessionId)).toEqual({ revoked: false, reason: null });
      expect((await call(me, 'DELETE', '/me/sessions/not-a-uuid')).status).toBe(422);
    });

    test('DELETE /v1/me/sessions/{id}: a session past its absolute expiry is 404 and left as it is', async () => {
      const id = await newMember();
      const me = await signIn(id);
      const lapsed = await signIn(id);
      // Never revoked, but past `absolute_expires_at`: it is not live, so there is nothing to end.
      await admin.db.execute(sql`
        UPDATE sessions SET absolute_expires_at = now() - interval '1 minute'
         WHERE id = ${lapsed.sessionId}::uuid`);
      expect((await call(me, 'DELETE', `/me/sessions/${lapsed.sessionId}`)).status).toBe(404);
      expect(await sessionRow(lapsed.sessionId)).toEqual({ revoked: false, reason: null });
      expect(await redis.exists(sessionDenyKey(lapsed.sessionId))).toBe(false);
    });

    for (const [method, path] of [
      ['POST', '/auth/logout-others'],
      ['DELETE', '/me/sessions'],
    ] as const) {
      test(`${method} ${path}: every other session ends, this one stays; idempotent`, async () => {
        const id = await newMember();
        const me = await signIn(id);
        const a = await signIn(id);
        const b = await signIn(id);
        expect((await call(me, method, path)).status).toBe(204);
        for (const pair of [a, b]) {
          expect(await sessionRow(pair.sessionId)).toEqual({
            revoked: true,
            reason: 'sign_out_others',
          });
          expect(await redis.exists(sessionDenyKey(pair.sessionId))).toBe(true);
        }
        expect(await sessionRow(me.sessionId)).toEqual({ revoked: false, reason: null });
        expect((await call(me, method, path)).status).toBe(204);
        expect((await call(me, 'GET', '/me')).status).toBe(200);
      });
    }

    test('POST /v1/auth/logout: this session ends with its refresh token; idempotent', async () => {
      const memberId = await newMember();
      const me = await signIn(memberId);
      expect((await call(me, 'POST', '/auth/logout')).status).toBe(204);
      expect(await sessionRow(me.sessionId)).toEqual({ revoked: true, reason: 'sign_out' });
      expect(await tokens.refresh(me.refreshToken)).toEqual({ refused: 'session_expired' });
      // The access token is refused at once; a second sign-out by the same token is a 401.
      expect((await call(me, 'POST', '/auth/logout')).status).toBe(401);
      const signOut = createSignOut({ database, tokens });
      expect(
        await signOut.end(
          { clientKind: 'app', memberId, sessionId: me.sessionId },
          { kind: 'this' },
        ),
      ).toBe(true);
    });

    test('P-1395: a deny-list failure after the commit: signed out all the same, the database refuses the tokens', async () => {
      const id = await newMember();
      const me = await signIn(id);
      const other = await signIn(id);
      const failing = appWith({
        signOut: createSignOut({
          database,
          tokens: { ...tokens, deny: () => Promise.reject(new Error('redis down')) },
        }),
      });
      expect((await call(me, 'POST', '/auth/logout-others', undefined, failing)).status).toBe(204);
      expect(await sessionRow(other.sessionId)).toEqual({
        revoked: true,
        reason: 'sign_out_others',
      });
      expect(await redis.exists(sessionDenyKey(other.sessionId))).toBe(false);
      expect((await call(other, 'GET', '/me')).status).toBe(401);
      expect((await call(me, 'POST', '/auth/logout', undefined, failing)).status).toBe(204);
      expect(await sessionRow(me.sessionId)).toEqual({ revoked: true, reason: 'sign_out' });
      expect((await call(me, 'GET', '/me')).status).toBe(401);
    });

    test('P-1395: a failed revoke rolls back and denies nothing: the session still works', async () => {
      const id = await newMember();
      const me = await signIn(id);
      const other = await signIn(id);
      let denies = 0;
      const failing = appWith({
        signOut: createSignOut({
          database,
          tokens: {
            ...tokens,
            deny: () => ((denies += 1), Promise.resolve()),
            revoke: () => Promise.reject(new Error('commit lost')),
          },
        }),
      });
      expect(
        (await call(me, 'DELETE', `/me/sessions/${other.sessionId}`, undefined, failing)).status,
      ).toBe(500);
      expect(await sessionRow(other.sessionId)).toEqual({ revoked: false, reason: null });
      // The deny comes only after a commit.
      expect(denies).toBe(0);
      expect(await redis.exists(sessionDenyKey(other.sessionId))).toBe(false);
      expect((await call(other, 'GET', '/me')).status).toBe(200);
    });

    // Push tokens go with the device's session (MOD-03-API-followup-forget-device-push; MOD-11
    // GAP-MOD11-58, TRX-175). Tokens are synthetic and go with their fixture users.
    let d = 0;
    const deviceOf = async (memberId: string) => {
      d += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO devices (user_id, fingerprint_hash, platform)
        VALUES (${memberId}::uuid, sha256(${`${run}.device.${d}`}::bytea), 'ios')
        RETURNING id::text AS id`);
      return row!.id;
    };
    const pushTokenOn = async (memberId: string, deviceId: string) => {
      d += 1;
      await admin.db.execute(sql`
        INSERT INTO push_tokens (user_id, device_id, token, platform)
        VALUES (${memberId}::uuid, ${deviceId}::uuid, ${`ExponentPushToken[${run}x${d}]`}, 'ios')`);
    };
    const tokensOn = async (deviceId: string) => {
      const [row] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM push_tokens WHERE device_id = ${deviceId}::uuid`);
      return row!.n;
    };

    test("POST /v1/auth/logout: this device's push tokens go, another device's stay", async () => {
      const id = await newMember();
      const [phone, tablet] = [await deviceOf(id), await deviceOf(id)];
      const me = await signIn(id, phone);
      await signIn(id, tablet);
      await pushTokenOn(id, phone);
      await pushTokenOn(id, phone);
      await pushTokenOn(id, tablet);
      expect((await call(me, 'POST', '/auth/logout')).status).toBe(204);
      expect([await tokensOn(phone), await tokensOn(tablet)]).toEqual([0, 1]);
    });

    test("DELETE /v1/me/sessions/{id}: the ended session's device loses its push tokens", async () => {
      const id = await newMember();
      const [phone, tablet] = [await deviceOf(id), await deviceOf(id)];
      const me = await signIn(id, phone);
      const other = await signIn(id, tablet);
      await pushTokenOn(id, phone);
      await pushTokenOn(id, tablet);
      expect((await call(me, 'DELETE', `/me/sessions/${other.sessionId}`)).status).toBe(204);
      expect([await tokensOn(phone), await tokensOn(tablet)]).toEqual([1, 0]);
    });

    test("POST /v1/auth/logout-others: the other devices' tokens go, this device's stay", async () => {
      const id = await newMember();
      const [phone, tablet] = [await deviceOf(id), await deviceOf(id)];
      const me = await signIn(id, phone);
      // An older session on this same phone ends too, but the phone is still signed in.
      await signIn(id, phone);
      await signIn(id, tablet);
      await pushTokenOn(id, phone);
      await pushTokenOn(id, tablet);
      expect((await call(me, 'POST', '/auth/logout-others')).status).toBe(204);
      expect([await tokensOn(phone), await tokensOn(tablet)]).toEqual([1, 0]);
    });

    test('a device with another live session of the member keeps its tokens', async () => {
      const id = await newMember();
      const phone = await deviceOf(id);
      const me = await signIn(id, phone);
      const stale = await signIn(id, phone);
      await pushTokenOn(id, phone);
      expect((await call(me, 'DELETE', `/me/sessions/${stale.sessionId}`)).status).toBe(204);
      expect(await tokensOn(phone)).toBe(1);
      // The last session on the phone ends: now its tokens go.
      expect((await call(me, 'POST', '/auth/logout')).status).toBe(204);
      expect(await tokensOn(phone)).toBe(0);
    });

    test("another member's tokens on a shared device are not touched", async () => {
      const id = await newMember();
      const otherMember = await newMember();
      const phone = await deviceOf(id);
      const me = await signIn(id, phone);
      await pushTokenOn(otherMember, phone);
      expect((await call(me, 'POST', '/auth/logout')).status).toBe(204);
      expect(await tokensOn(phone)).toBe(1);
    });

    test("another member still signed in on the same phone does not keep this member's tokens", async () => {
      const id = await newMember();
      const otherMember = await newMember();
      const phone = await deviceOf(id);
      const me = await signIn(id, phone);
      await signIn(otherMember, phone);
      await pushTokenOn(id, phone);
      expect((await call(me, 'POST', '/auth/logout')).status).toBe(204);
      expect(await tokensOn(phone)).toBe(0);
    });

    test('a sign-out that rolls back keeps the push tokens', async () => {
      const id = await newMember();
      const [phone, tablet] = [await deviceOf(id), await deviceOf(id)];
      const me = await signIn(id, phone);
      const other = await signIn(id, tablet);
      await pushTokenOn(id, tablet);
      const failing = appWith({
        signOut: createSignOut({
          database,
          tokens: { ...tokens, revoke: () => Promise.reject(new Error('commit lost')) },
        }),
      });
      expect(
        (await call(me, 'DELETE', `/me/sessions/${other.sessionId}`, undefined, failing)).status,
      ).toBe(500);
      expect(await sessionRow(other.sessionId)).toEqual({ revoked: false, reason: null });
      expect(await tokensOn(tablet)).toBe(1);
    });

    test('without wiring every account route answers 503', async () => {
      const me = await signIn(await newMember());
      const bare = appWith({});
      for (const [method, path] of [
        ['GET', '/me'],
        ['GET', '/me/entitlements'],
        ['GET', '/me/settings'],
        ['GET', '/me/sessions'],
        ['POST', '/auth/logout'],
      ] as const) {
        expect((await call(me, method, path, undefined, bare)).status).toBe(503);
      }
    });

    // MOD-19-QA-followup-route-coverage-1 (P-0603, TRX-388): DELETE /v1/me/sessions against its
    // contract: 204 ends every other session and keeps this one, 401 without a token, 503 when the
    // sign-out dependency is unwired. 500 is the error handler's one test; the route has no 429.
    test('DELETE /v1/me/sessions: 204 ends the others, 401 without a token, 503 unwired (contract)', async () => {
      const id = await newMember();
      const me = await signIn(id);
      const second = await signIn(id);
      const third = await signIn(id);
      await expectContract(
        meSessionsDeleteOthersRoute,
        await call(me, 'DELETE', '/me/sessions'),
        204,
      );
      expect(await sessionRow(second.sessionId)).toEqual({
        revoked: true,
        reason: 'sign_out_others',
      });
      expect(await sessionRow(third.sessionId)).toEqual({
        revoked: true,
        reason: 'sign_out_others',
      });
      expect(await sessionRow(me.sessionId)).toEqual({ revoked: false, reason: null });
      await expectContract(
        meSessionsDeleteOthersRoute,
        await app.request('/v1/me/sessions', { method: 'DELETE' }),
        401,
      );
      const { signOut: _unwired, ...rest } = fullDeps();
      await expectContract(
        meSessionsDeleteOthersRoute,
        await call(me, 'DELETE', '/me/sessions', undefined, appWith(rest)),
        503,
      );
    });
  },
);

import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { addSignInMethodRoute, removeSignInMethodRoute } from '@1minitman/contracts/routes';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync, randomBytes, randomInt, sign } from 'node:crypto';
import { createMemberGuards, createRedisSessionDenyList } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { hashPassword } from '../../platform/passwords';
import {
  createPolicyStore,
  createRedisRateLimiter,
  ipCounterKey,
  postgresPolicySource,
  rateLimitKeys,
  type RateLimits,
} from '../../platform/rate-limit';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  createCredentialCore,
  createSessionTokens,
  createSignInMethodsModule,
  mountSignInMethodsRoutes,
  oauthAudiencesFromEnv,
  postgresAccountStatus,
} from './index';
import { localIntegrityVerifier } from './infrastructure/credential-adapters';
import { nonceKey } from './infrastructure/provider-nonces';
import { PROVIDERS, type Fetch } from './infrastructure/provider-tokens';
import { reauthKey } from './infrastructure/token-sessions';
import type { SignInMethodsStore } from './application/sign-in-methods';
import { createSignInMethodsStore } from './infrastructure/sign-in-methods-store';
import { slowNonceRedis } from './slow-nonce-redis.test-support';

// Integration: MOD-03-API-06b through the HTTP routes, on the local PostgreSQL and Redis. The
// providers' keys are generated here and served by a fake fetch: no provider is called. Every
// member, number, identity and key is made for this run and removed after it. Phone numbers are
// synthetic: `+2340000…` is not a dialable Nigerian number.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Sign-in method tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI');
}

const logger = createLogger('error');
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
/** A test address per run (RFC 2544 benchmark range), so `login.ip` counts this run alone. */
const IP = `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
const AUDIENCES = oauthAudiencesFromEnv({
  GOOGLE_OAUTH_WEB_CLIENT_ID: 'web-client',
  GOOGLE_OAUTH_IOS_CLIENT_ID: '',
  GOOGLE_OAUTH_ANDROID_CLIENT_ID: '',
  APPLE_SERVICES_ID: '',
  APPLE_APP_BUNDLE_ID: 'app.bundle',
});

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256' }] };
const fetchKeys: Fetch = () => Promise.resolve(new Response(JSON.stringify(JWKS)));
const keysDown: Fetch = () => Promise.reject(new Error('ECONNREFUSED'));

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// P-1361 (TRX-1136): the run's address keeps its `login.ip` counters under these hashed names;
// they are cleared before the run and deleted after it (the raw-address names were never written).
/** Every Redis key the per-address policies of these routes keep for `ip`, hashed as they are. */
const ipLimitKeys = (ip: string) => {
  const { counter, lock } = rateLimitKeys('login.ip', sha(ipCounterKey(ip)));
  return [counter, lock];
};

type Body = Record<string, unknown> & { methods?: Record<string, unknown>[] };

/** One argon2 hash of the test password for every fixture in this file: each hash costs
 * ~130 ms, and no test here tells two records apart by their hash. */
let passwordHashOnce: Promise<string> | undefined;
const sharedPasswordHash = () => (passwordHashOnce ??= hashPassword('a synthetic passphrase'));

describe.skipIf(!ready)('sign-in methods through the routes (MOD-03-API-06b)', () => {
  let database: Database;
  let admin: Database;
  let redis: RedisClient;
  let rateLimits: RateLimits;
  const emails: string[] = [];
  const redisKeys = new Set<string>(ipLimitKeys(IP));
  const { privateKey: jwtPrivate, publicKey: jwtPublic } = generateKeyPairSync('ed25519');
  const access = createAccessTokens(
    accessTokenKeysFromEnv({
      JWT_PRIVATE_KEY: jwtPrivate.export({ format: 'pem', type: 'pkcs8' }).toString(),
      JWT_PUBLIC_KEY: jwtPublic.export({ format: 'pem', type: 'spki' }).toString(),
    })!,
    accessTokenIssuer('local'),
  );
  let sessions: ReturnType<typeof createSessionTokens>;

  const appWith = (
    withModule: boolean,
    fetch: Fetch = fetchKeys,
    store?: SignInMethodsStore,
    nonce?: { redis: RedisClient; timeoutMs: number },
  ) => {
    const core = createCredentialCore({
      database,
      redis,
      rateLimits,
      breach: { isBreached: (password) => Promise.resolve(password === 'a breached passphrase') },
      integrity: localIntegrityVerifier,
      logger,
    });
    const methods = createSignInMethodsModule({
      database,
      redis: nonce?.redis ?? redis,
      ...(nonce ? { redisTimeoutMs: nonce.timeoutMs } : {}),
      core,
      audiences: AUDIENCES,
      fetch,
      logger,
      ...(store ? { store } : {}),
    });
    const guards = createMemberGuards({
      tokens: access,
      denyList: createRedisSessionDenyList(redis),
      recentAuth: sessions.recentAuth,
      accountStatus: postgresAccountStatus(database),
    });
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountSignInMethodsRoutes(
      v1,
      withModule ? { guards, rateLimits, methods } : { guards, rateLimits },
    );
    app.route('/', v1);
    return app;
  };
  let app: ReturnType<typeof appWith>;

  let n = 0;
  const fresh = (what: string) => {
    n += 1;
    return `${what}-${run}-${n}`;
  };

  /** A member with the given methods, signed in on one device; `recent` opens the re-auth window. */
  const member = async (
    has: { password?: boolean; google?: string; apple?: string; phone?: boolean } = {},
    { status = 'active', recent = true }: { status?: string; recent?: boolean } = {},
  ) => {
    const email = `${fresh('member')}@example.test`;
    emails.push(email);
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, email_verified_at)
      VALUES (${email}, 'Synthetic', ${status}::account_status_t,
              ${status === 'onboarding' ? 4 : 10}, now())
      RETURNING id::text AS id`);
    const id = row!.id;
    if (has.password) {
      await admin.db.execute(sql`
        INSERT INTO password_credentials (user_id, password_hash)
        VALUES (${id}::uuid, ${await sharedPasswordHash()})`);
    }
    for (const provider of ['google', 'apple'] as const) {
      const sub = has[provider];
      if (sub) {
        await admin.db.execute(sql`
          INSERT INTO oauth_identities (user_id, provider, provider_sub, provider_email,
                                        email_verified)
          VALUES (${id}::uuid, ${provider}::oauth_provider_t, ${sub}, ${email}, true)`);
      }
    }
    let e164: string | null = null;
    if (has.phone) {
      e164 = `+2340000${randomInt(1_000_000, 9_999_999)}`;
      await admin.db.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country, verified_at, verified_channel,
                                   sign_in_enabled)
        VALUES (${id}::uuid, ${e164}, 'NG', now(), 'sms', true)`);
    }
    const [deviceRow] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform)
      VALUES (${id}::uuid, ${Buffer.from(sha(fresh('device')), 'hex')}, 'ios')
      RETURNING id::text AS id`);
    const tokens = await withMemberTx(database, id, (tx) =>
      sessions.startSession(tx, {
        clientKind: 'app',
        memberId: id,
        authMethod: 'password',
        deviceId: deviceRow!.id,
        ip: null,
        city: null,
      }),
    );
    redisKeys.add(reauthKey(tokens.sessionId));
    if (recent) await sessions.openReauthWindow(tokens.sessionId);
    return { id, email, e164, token: tokens.accessToken };
  };

  const call = async (
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    bearer: string | null,
    body?: unknown,
  ) => {
    // Full paths at each call site, so the freeze scan reads each operation (P-0603).
    const res = await app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': IP,
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Body };
  };

  /** A signed id token for `sub` and a fresh nonce for it. */
  const token = (provider: 'google' | 'apple', sub: string, email?: string) => {
    const nonce = randomBytes(24).toString('base64url');
    redisKeys.add(nonceKey(provider, nonce));
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: PROVIDERS[provider].issuers[0],
      aud: provider === 'google' ? 'web-client' : 'app.bundle',
      iat: now,
      exp: now + 600,
      sub,
      nonce: provider === 'apple' ? sha(nonce) : nonce,
      ...(email ? { email, email_verified: true } : {}),
    };
    const signing = `${b64({ alg: 'RS256', kid: 'test-kid' })}.${b64(claims)}`;
    const signature = sign('RSA-SHA256', Buffer.from(signing), privateKey).toString('base64url');
    return { id_token: `${signing}.${signature}`, nonce };
  };

  const kinds = (body: Body) => (body.methods ?? []).map((m) => m.method);

  const identities = async (memberId: string) => [
    ...(await admin.db.execute<{ provider: string; linked_via: string; live: boolean }>(sql`
      SELECT provider::text AS provider, linked_via, unlinked_at IS NULL AS live
        FROM oauth_identities WHERE user_id = ${memberId}::uuid ORDER BY linked_at`)),
  ];

  beforeAll(async () => {
    database = createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    redis = new RedisClient(redisUrl!);
    const policies = createPolicyStore(postgresPolicySource(database));
    await policies.reload();
    rateLimits = { policies, limiter: createRedisRateLimiter(redis) };
    // P-1361: the run's default address starts with empty counters.
    for (const key of ipLimitKeys(IP)) await redis.del(key);
    sessions = createSessionTokens({ database, redis, access, logger });
    app = appWith(true);
  });

  afterAll(async () => {
    if (emails.length > 0) {
      const list = sql.join(
        emails.map((e) => sql`${e}`),
        sql`, `,
      );
      // Under the shared-tables lock, as the other suites deleting users do (P-0193).
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email IN (${list})`),
        adminUrl,
      );
    }
    for (const key of redisKeys) await redis.del(key);
    redis.close();
    await Promise.all([database.close(), admin.close()]);
  });

  test('the list needs a session but no re-auth; the only method is not removable', async () => {
    expect((await call('GET', '/v1/me/sign-in-methods', null)).status).toBe(401);
    const one = await member({ password: true }, { recent: false });
    const res = await call('GET', '/v1/me/sign-in-methods', one.token);
    expect(res.status).toBe(200);
    expect(res.body.methods).toEqual([
      { method: 'password', added_at: expect.any(String), removable: false },
    ]);
  });

  test('every method in a fixed order, with masked hints, all removable', async () => {
    const sub = fresh('sub');
    const many = await member({ password: true, apple: sub, google: fresh('sub'), phone: true });
    const res = await call('GET', '/v1/me/sign-in-methods', many.token);
    expect(kinds(res.body)).toEqual(['password', 'google', 'apple', 'phone']);
    const [, google, , phone] = res.body.methods!;
    expect(google!.email_hint).toBe(`m•••@example.test`);
    expect(phone!.phone_hint).toBe(`•••• ${many.e164!.slice(-4)}`);
    expect(res.body.methods!.every((m) => m.removable === true)).toBe(true);
  });

  test('a phone that may not sign in is not a method (GAP-MOD03-67)', async () => {
    const one = await member({ password: true, phone: true });
    await admin.db.execute(sql`
      UPDATE phone_numbers SET sign_in_enabled = false WHERE user_id = ${one.id}::uuid`);
    expect(kinds((await call('GET', '/v1/me/sign-in-methods', one.token)).body)).toEqual([
      'password',
    ]);
  });

  test('writes need re-auth in the last five minutes (rule 25)', async () => {
    const one = await member({ password: true, google: fresh('sub') }, { recent: false });
    const add = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'password',
      password: 'x'.repeat(12),
    });
    expect(add.status).toBe(403);
    expect(add.body.reason).toBe('reauth_required');
    expect((await call('DELETE', '/v1/me/sign-in-methods/google', one.token)).status).toBe(403);
  });

  test('an account still in onboarding is refused (GAP-MOD03-73)', async () => {
    const one = await member({ password: true }, { status: 'onboarding' });
    const res = await call('GET', '/v1/me/sign-in-methods', one.token);
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('onboarding_incomplete');
  });

  test('link Google from settings; the nonce is spent once; a second Google is refused', async () => {
    const one = await member({ password: true });
    const sub = fresh('sub');
    const proof = token('google', sub, one.email);
    const res = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'google',
      ...proof,
    });
    expect(res.status).toBe(200);
    expect(kinds(res.body)).toEqual(['password', 'google']);
    expect(await identities(one.id)).toEqual([
      { provider: 'google', linked_via: 'settings', live: true },
    ]);

    const replay = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'google',
      ...proof,
    });
    expect(replay.status).toBe(401);
    expect(replay.body.reason).toBe('provider_token_invalid');

    const again = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'google',
      ...token('google', fresh('sub')),
    });
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe('method_already_linked');
  });

  test('an identity live on another account is 409 provider_conflict', async () => {
    const sub = fresh('sub');
    await member({ password: true, apple: sub });
    const other = await member({ password: true });
    const res = await call('POST', '/v1/me/sign-in-methods', other.token, {
      method: 'apple',
      ...token('apple', sub),
    });
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('provider_conflict');
    expect(await identities(other.id)).toEqual([]);
  });

  test('unlinking and linking the same identity again reuses its row (GAP-MOD03-30)', async () => {
    const sub = fresh('sub');
    const one = await member({ password: true, google: sub });
    expect((await call('DELETE', '/v1/me/sign-in-methods/google', one.token)).status).toBe(204);
    expect(await identities(one.id)).toEqual([
      { provider: 'google', linked_via: 'signup', live: false },
    ]);
    const res = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'google',
      ...token('google', sub),
    });
    expect(res.status).toBe(200);
    expect(await identities(one.id)).toEqual([
      { provider: 'google', linked_via: 'settings', live: true },
    ]);
  });

  test('a provider-only member adds a first password, once, by the sign-up rules', async () => {
    const one = await member({ apple: fresh('sub') });
    const short = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'password',
      password: 'short',
    });
    expect(short.status).toBe(422);
    const breached = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'password',
      password: 'a breached passphrase',
    });
    expect(breached.status).toBe(422);
    expect(breached.body.errors).toEqual([expect.objectContaining({ code: 'breached' })]);

    const res = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'password',
      password: 'a new synthetic passphrase',
    });
    expect(res.status).toBe(200);
    expect(kinds(res.body)).toEqual(['password', 'apple']);
    const again = await call('POST', '/v1/me/sign-in-methods', one.token, {
      method: 'password',
      password: 'another synthetic passphrase',
    });
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe('method_already_linked');
  });

  test('removing: the password, then the phone keeps its number, never the last', async () => {
    const one = await member({ password: true, phone: true, google: fresh('sub') });
    expect((await call('DELETE', '/v1/me/sign-in-methods/password', one.token)).status).toBe(204);
    const [pwd] = await admin.db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM password_credentials WHERE user_id = ${one.id}::uuid`);
    expect(pwd!.count).toBe(0);

    expect((await call('DELETE', '/v1/me/sign-in-methods/phone', one.token)).status).toBe(204);
    const [phone] = await admin.db.execute<{ enabled: boolean; released: boolean }>(sql`
      SELECT sign_in_enabled AS enabled, released_at IS NOT NULL AS released
        FROM phone_numbers WHERE user_id = ${one.id}::uuid`);
    expect(phone).toEqual({ enabled: false, released: false });

    const missing = await call('DELETE', '/v1/me/sign-in-methods/apple', one.token);
    expect(missing.status).toBe(404);
    const last = await call('DELETE', '/v1/me/sign-in-methods/google', one.token);
    expect(last.status).toBe(409);
    expect(last.body.reason).toBe('last_method');
    expect(kinds((await call('GET', '/v1/me/sign-in-methods', one.token)).body)).toEqual([
      'google',
    ]);
  });

  test('two removals at once leave one method (rule 17)', async () => {
    const one = await member({ password: true, google: fresh('sub') });
    // Each removal waits in its read of the methods until both have read, or 1 s. With the
    // member row locked first, the second cannot read before the first commits, so it waits
    // out the second and then sees one method. Without the lock both read two and both remove.
    const base = createSignInMethodsStore();
    let arrived = 0;
    const barrier: SignInMethodsStore = {
      ...base,
      methods: async (tx, memberId) => {
        const rows = await base.methods(tx, memberId);
        arrived += 1;
        for (let i = 0; i < 20 && arrived < 2; i += 1) await Bun.sleep(50);
        return rows;
      },
    };
    app = appWith(true, fetchKeys, barrier);
    try {
      const results = await Promise.all([
        call('DELETE', '/v1/me/sign-in-methods/password', one.token),
        call('DELETE', '/v1/me/sign-in-methods/google', one.token),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
      expect(results.find((r) => r.status === 409)!.body.reason).toBe('last_method');
    } finally {
      app = appWith(true);
    }
    expect(kinds((await call('GET', '/v1/me/sign-in-methods', one.token)).body)).toHaveLength(1);
  });

  test('a released phone is neither listed nor counted (GAP-MOD03-67)', async () => {
    const one = await member({ password: true, phone: true });
    await admin.db.execute(sql`
      UPDATE phone_numbers SET released_at = now() WHERE user_id = ${one.id}::uuid`);
    expect(kinds((await call('GET', '/v1/me/sign-in-methods', one.token)).body)).toEqual([
      'password',
    ]);
    const last = await call('DELETE', '/v1/me/sign-in-methods/password', one.token);
    expect([last.status, last.body.reason]).toEqual([409, 'last_method']);
  });

  test('removing a phone that was released is 404 and leaves its row as it is', async () => {
    const one = await member({ password: true, phone: true, google: fresh('sub') });
    await admin.db.execute(sql`
      UPDATE phone_numbers SET released_at = now() WHERE user_id = ${one.id}::uuid`);
    expect((await call('DELETE', '/v1/me/sign-in-methods/phone', one.token)).status).toBe(404);
    // The route refuses on the method list first; the store's own filter is held here directly.
    const store = createSignInMethodsStore();
    expect(await admin.db.transaction((tx) => store.disablePhone(tx, one.id))).toBe(false);
    const [phone] = await admin.db.execute<{ enabled: boolean }>(sql`
      SELECT sign_in_enabled AS enabled FROM phone_numbers WHERE user_id = ${one.id}::uuid`);
    expect(phone!.enabled).toBe(true);
  });

  test('a SIM swap cannot coexist with phone sign-in: the schema refuses it', async () => {
    // The store's `sim_swap_detected_at IS NULL` filter is defence in depth: a CHECK on
    // `phone_numbers` already keeps a swapped number from signing in.
    const one = await member({ password: true, phone: true });
    const refused = await admin.db
      .execute(
        sql`
        UPDATE phone_numbers SET sim_swap_detected_at = now() WHERE user_id = ${one.id}::uuid`,
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(String((refused as { cause?: unknown } | null)?.cause ?? refused)).toContain(
      'phone_numbers_check1',
    );
  });

  test('removing Google leaves Apple linked', async () => {
    const one = await member({ google: fresh('sub'), apple: fresh('sub') });
    expect((await call('DELETE', '/v1/me/sign-in-methods/google', one.token)).status).toBe(204);
    expect(kinds((await call('GET', '/v1/me/sign-in-methods', one.token)).body)).toEqual(['apple']);
    const rows = await admin.db.execute<{ provider: string; unlinked: boolean }>(sql`
      SELECT provider::text AS provider, unlinked_at IS NOT NULL AS unlinked
        FROM oauth_identities WHERE user_id = ${one.id}::uuid ORDER BY provider`);
    expect([...rows]).toEqual([
      { provider: 'apple', unlinked: false },
      { provider: 'google', unlinked: true },
    ]);
  });

  test('an unknown method is a validation error', async () => {
    const one = await member({ password: true });
    expect((await call('DELETE', '/v1/me/sign-in-methods/email', one.token)).status).toBe(422);
  });

  test('P-1006: the module passes redisTimeoutMs to the nonce ledger: a nonce SET past it fails closed', async () => {
    const one = await member({ password: true });
    try {
      // The SET answers 60 ms late: past the module's 20 ms, inside the ledger's coded 100 ms.
      app = appWith(true, fetchKeys, undefined, {
        redis: slowNonceRedis(redis, 60),
        timeoutMs: 20,
      });
      const refused = await call('POST', '/v1/me/sign-in-methods', one.token, {
        method: 'google',
        ...token('google', fresh('sub'), one.email),
      });
      // The ledger fails closed: the nonce cannot be checked, so nothing is linked.
      expect([refused.status, refused.body.reason]).toEqual([503, 'dependency_unavailable']);
      // Positive control: the same delay under a 1 s timeout spends the nonce and links.
      app = appWith(true, fetchKeys, undefined, {
        redis: slowNonceRedis(redis, 60),
        timeoutMs: 1000,
      });
      const linked = await call('POST', '/v1/me/sign-in-methods', one.token, {
        method: 'google',
        ...token('google', fresh('sub'), one.email),
      });
      expect(linked.status).toBe(200);
    } finally {
      app = appWith(true);
    }
  });

  test('provider keys out of reach are 502 provider_error', async () => {
    const one = await member({ password: true });
    app = appWith(true, keysDown);
    try {
      const res = await call('POST', '/v1/me/sign-in-methods', one.token, {
        method: 'apple',
        ...token('apple', fresh('sub')),
      });
      expect(res.status).toBe(502);
      expect(res.body.reason).toBe('provider_error');
    } finally {
      app = appWith(true);
    }
  });

  test('without the module every route answers 503', async () => {
    const one = await member({ password: true });
    app = appWith(false);
    try {
      expect((await call('GET', '/v1/me/sign-in-methods', one.token)).status).toBe(503);
      expect((await call('DELETE', '/v1/me/sign-in-methods/password', one.token)).status).toBe(503);
    } finally {
      app = appWith(true);
    }
  });

  // MOD-19-QA-followup-route-coverage-1 (P-0603, TRX-388): both routes against their contracts,
  // every declared status but 500 (the error handler's one test) and 429 (the rate-limit suite):
  // each body as declared, each problem code one the route declares for its status. An account
  // still in onboarding gets the guard's 409 onboarding_incomplete, which the routes do not
  // declare (GAP-MOD19-12, P-0604).
  const send = (
    target: ReturnType<typeof appWith>,
    method: 'POST' | 'DELETE',
    path: string,
    bearer: string | null,
    body?: unknown,
  ) =>
    target.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': IP,
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  test('POST /v1/me/sign-in-methods: 200, 401, 403, 409, 422, 502, 503 (contract)', async () => {
    const route = addSignInMethodRoute;
    const one = await member({ password: true });
    const google = (sub = fresh('sub')) => ({
      method: 'google',
      ...token('google', sub, one.email),
    });
    await expectContract(
      route,
      await send(app, 'POST', '/v1/me/sign-in-methods', one.token, google()),
      200,
    );
    await expectContract(
      route,
      await send(app, 'POST', '/v1/me/sign-in-methods', null, google()),
      401,
    );
    const stale = await member({ password: true }, { recent: false });
    await expectContract(
      route,
      await send(app, 'POST', '/v1/me/sign-in-methods', stale.token, {
        method: 'password',
        password: 'x'.repeat(12),
      }),
      403,
    );
    await expectContract(
      route,
      await send(app, 'POST', '/v1/me/sign-in-methods', one.token, google()),
      409,
    );
    await expectContract(
      route,
      await send(app, 'POST', '/v1/me/sign-in-methods', one.token, { method: 'carrier-pigeon' }),
      422,
    );
    const two = await member({ password: true });
    await expectContract(
      route,
      await send(appWith(true, keysDown), 'POST', '/v1/me/sign-in-methods', two.token, {
        method: 'apple',
        ...token('apple', fresh('sub')),
      }),
      502,
    );
    await expectContract(
      route,
      await send(appWith(false), 'POST', '/v1/me/sign-in-methods', two.token, google()),
      503,
    );
  });

  test('DELETE /v1/me/sign-in-methods/{method}: 204, 401, 403, 404, 409, 422, 503 (contract)', async () => {
    const route = removeSignInMethodRoute;
    const one = await member({ password: true, google: fresh('sub') });
    await expectContract(
      route,
      await send(app, 'DELETE', '/v1/me/sign-in-methods/password', one.token),
      204,
    );
    await expectContract(
      route,
      await send(app, 'DELETE', '/v1/me/sign-in-methods/google', null),
      401,
    );
    const stale = await member({ password: true, google: fresh('sub') }, { recent: false });
    await expectContract(
      route,
      await send(app, 'DELETE', '/v1/me/sign-in-methods/google', stale.token),
      403,
    );
    await expectContract(
      route,
      await send(app, 'DELETE', '/v1/me/sign-in-methods/apple', one.token),
      404,
    );
    await expectContract(
      route,
      await send(app, 'DELETE', '/v1/me/sign-in-methods/google', one.token),
      409,
    );
    await expectContract(
      route,
      await send(app, 'DELETE', '/v1/me/sign-in-methods/email', one.token),
      422,
    );
    // A recent sign-in, so the recent-auth check (403) passes and the unwired port answers.
    const recent = await member({ password: true, google: fresh('sub') });
    await expectContract(
      route,
      await send(appWith(false), 'DELETE', '/v1/me/sign-in-methods/password', recent.token),
      503,
    );
  });
});

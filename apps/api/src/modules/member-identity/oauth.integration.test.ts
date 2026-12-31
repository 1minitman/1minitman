import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync, randomBytes, randomInt, sign } from 'node:crypto';
import { createMemberGuards, createRedisSessionDenyList } from '../../platform/auth';
import { edgeCity, requestContext } from '../../platform/http/middleware';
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
import type { CodeEmailSender } from './application/credential-ports';
import { accountSubject } from './application/lockout-service';
import { subjectHash } from './application/oauth-sign-in';
import { destinationHash } from './domain/otp';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  createCredentialCore,
  createOAuthModule,
  createSessionTokens,
  createSignInModule,
  fingerprintHash,
  mountOAuthRoutes,
  mountSignInRoutes,
  mountTokenRoutes,
  oauthAudiencesFromEnv,
  pendingSignInKey,
  postgresAccountStatus,
  webSessionGuard,
  type WebSessionOptions,
} from './index';
import { localIntegrityVerifier, otpCooldownKey } from './infrastructure/credential-adapters';
import { linkTokenKey } from './infrastructure/link-tokens';
import { nonceKey } from './infrastructure/provider-nonces';
import { PROVIDERS, type Fetch } from './infrastructure/provider-tokens';
import { slowNonceRedis } from './slow-nonce-redis.test-support';

// Integration: MOD-03-API-06a through the HTTP routes, on the local PostgreSQL and Redis. The
// providers' keys are generated here and served by a fake fetch: no provider is called. Every
// member, identity and key is made for this run and removed after it.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('OAuth tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI');
}

const logger = createLogger('error');
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const PASSWORD = 'a synthetic link passphrase';
/** A test address per run (RFC 2544 benchmark range), so `login.ip` counts this run alone. */
const IP = `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
const AUDIENCES = oauthAudiencesFromEnv({
  GOOGLE_OAUTH_WEB_CLIENT_ID: ' web-client ',
  GOOGLE_OAUTH_IOS_CLIENT_ID: '',
  GOOGLE_OAUTH_ANDROID_CLIENT_ID: 'android-client',
  APPLE_SERVICES_ID: 'services.id',
  APPLE_APP_BUNDLE_ID: 'app.bundle',
});

// The providers' signing key, published under one kid for both.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256' }] };
const fetchKeys: Fetch = () => Promise.resolve(new Response(JSON.stringify(JWKS)));
const keysDown: Fetch = () => Promise.reject(new Error('ECONNREFUSED'));

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// P-1361 (TRX-1136): a case's own address comes from a counter over one random base per run,
// never a fresh random draw, and its per-address counters are cleared before the case uses it. A
// random draw could hand a case an address an earlier run had used within the limit's window.
// The base only keeps runs apart; inside a run no two addresses repeat.
const IP_BASE = randomInt(0, 65_536 - 1_024);
let ipCount = 0;
/** The next address in 198.19.0.0/16 (RFC 2544) that no other case in this run uses. */
const nextIp = () => {
  ipCount += 1;
  const k = IP_BASE + ipCount;
  return `198.19.${k >> 8}.${k & 255}`;
};
/** Every Redis key the per-address policies of these routes keep for `ip`, hashed as they are. */
const ipLimitKeys = (ip: string) => {
  const { counter, lock } = rateLimitKeys('login.ip', sha(ipCounterKey(ip)));
  return [counter, lock];
};

/** The codes the fake sender was asked to send, newest last. */
const sent: { to: string; code: string; purpose: string }[] = [];
const emailSender: CodeEmailSender = {
  send: (input) => {
    sent.push({ to: input.to, code: input.code, purpose: input.purpose });
    return Promise.resolve();
  },
};

/** One argon2 hash of the test password for every fixture in this file: each hash costs
 * ~130 ms, and no test here tells two records apart by their hash. */
let passwordHashOnce: Promise<string> | undefined;
const sharedPasswordHash = () => (passwordHashOnce ??= hashPassword(PASSWORD));

const banDevice = async (db: Database, hash: string) => {
  await db.db.execute(sql`
    INSERT INTO risk_devices (fingerprint_hash, banned_at, ban_reason)
    VALUES (${Buffer.from(hash, 'hex')}, now(), 'Synthetic test ban')
    ON CONFLICT (fingerprint_hash) DO UPDATE SET banned_at = now()`);
  return () =>
    db.db.execute(
      sql`DELETE FROM risk_devices WHERE fingerprint_hash = ${Buffer.from(hash, 'hex')}`,
    );
};
describe.skipIf(!ready)('Google and Apple sign-in through the routes (MOD-03-API-06a)', () => {
  let database: Database;
  let admin: Database;
  let redis: RedisClient;
  let rateLimits: RateLimits;
  let registrationOpen = true;
  const emails: string[] = [];
  const subs: string[] = [];
  const redisKeys = new Set<string>(ipLimitKeys(IP));
  /** `ip`, its per-address counters cleared, so a key left by an earlier run cannot count here. */
  const cleared = async (ip: string) => {
    for (const key of ipLimitKeys(ip)) {
      redisKeys.add(key);
      await redis.del(key);
    }
    return ip;
  };
  /** An address of the case's own (`nextIp`), so a per-address limit never adds up across cases. */
  const freshIp = () => cleared(nextIp());
  const { privateKey: jwtPrivate, publicKey: jwtPublic } = generateKeyPairSync('ed25519');
  const access = createAccessTokens(
    accessTokenKeysFromEnv({
      JWT_PRIVATE_KEY: jwtPrivate.export({ format: 'pem', type: 'pkcs8' }).toString(),
      JWT_PUBLIC_KEY: jwtPublic.export({ format: 'pem', type: 'spki' }).toString(),
    })!,
    accessTokenIssuer('local'),
  );

  const appWith = (
    withModule: boolean,
    fetch: Fetch = fetchKeys,
    web?: WebSessionOptions,
    trustEdgeCity = false,
    nonce?: { redis: RedisClient; timeoutMs: number },
  ) => {
    const sessions = createSessionTokens({ database, redis, access, logger });
    const core = createCredentialCore({
      database,
      redis,
      rateLimits,
      breach: { isBreached: () => Promise.resolve(false) },
      integrity: localIntegrityVerifier,
      logger,
    });
    const signIn = createSignInModule({
      database,
      appEnv: 'local',
      redis,
      core,
      sessions,
      logger,
      senders: { email: emailSender },
    });
    const oauth = createOAuthModule({
      database,
      redis: nonce?.redis ?? redis,
      ...(nonce ? { redisTimeoutMs: nonce.timeoutMs } : {}),
      rateLimits,
      flags: { isOn: () => Promise.resolve(registrationOpen) },
      core,
      signIn,
      sessions,
      audiences: AUDIENCES,
      fetch,
      sender: emailSender,
      logger,
    });
    const guards = createMemberGuards({
      tokens: access,
      denyList: createRedisSessionDenyList(redis),
      recentAuth: sessions.recentAuth,
      accountStatus: postgresAccountStatus(database),
    });
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.use('*', edgeCity({ trusted: trustEdgeCity }));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    // The web app's cookie session (MOD-03-API-09), as the member surface mounts it.
    if (web) {
      v1.use('*', webSessionGuard(web));
      mountTokenRoutes(v1, { tokens: sessions, web });
    }
    mountSignInRoutes(v1, { guards, rateLimits, signIn });
    mountOAuthRoutes(v1, {
      rateLimits,
      ...(withModule ? { oauth } : {}),
      ...(web ? { web } : {}),
    });
    app.route('/', v1);
    return app;
  };
  let app: ReturnType<typeof appWith>;

  const post = (
    path: string,
    body: unknown,
    platform = 'ios',
    extra: Record<string, string> = {},
  ) =>
    app.request(`/v1${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-platform': platform,
        'cf-connecting-ip': IP,
        ...extra,
      },
      body: JSON.stringify(body),
    });

  let n = 0;
  const fresh = (what: string) => {
    n += 1;
    return `${what}-${run}-${n}`;
  };

  /** A provider identity for this run; its `sub` and address are cleaned up after. */
  const person = (email = `${fresh('oauth')}@example.test`) => {
    const sub = fresh('sub');
    subs.push(sub);
    emails.push(email);
    return { sub, email };
  };

  /** A signed id token and a fresh nonce for it. */
  const token = (
    provider: 'google' | 'apple',
    claims: Record<string, unknown>,
    { aud = provider === 'google' ? 'web-client' : 'app.bundle' }: { aud?: string } = {},
  ) => {
    const nonce = randomBytes(24).toString('base64url');
    redisKeys.add(nonceKey(provider, nonce));
    const now = Math.floor(Date.now() / 1000);
    const body = {
      iss: PROVIDERS[provider].issuers[0],
      aud,
      iat: now,
      exp: now + 600,
      nonce: provider === 'apple' ? sha(nonce) : nonce,
      ...claims,
    };
    const signing = `${b64({ alg: 'RS256', kid: 'test-kid' })}.${b64(body)}`;
    const signature = sign('RSA-SHA256', Buffer.from(signing), privateKey).toString('base64url');
    return { id_token: `${signing}.${signature}`, nonce };
  };

  const device = (id = fresh('device')) => {
    const hash = fingerprintHash(id)!;
    redisKeys.add(`rl:signup.device:${hash}`).add(`lock:signup.device:${hash}`);
    return id;
  };

  const oauth = async (
    provider: 'google' | 'apple',
    claims: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => {
    const res = await post(`/auth/oauth/${provider}`, {
      ...token(provider, claims),
      intent: 'sign_in',
      device_id: device(),
      ...extra,
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.link_token === 'string') redisKeys.add(linkTokenKey(body.link_token));
    if (typeof body.pending_token === 'string') {
      redisKeys.add(pendingSignInKey(body.pending_token));
    }
    return { status: res.status, body };
  };

  /** A member with a password, as e-mail sign-up and onboarding leave one. */
  const signedUpMember = async (email = `${fresh('member')}@example.test`) => {
    emails.push(email);
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, email_verified_at)
      VALUES (${email}, 'Synthetic', 'active', 10, now())
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO password_credentials (user_id, password_hash)
      VALUES (${row!.id}::uuid, ${await sharedPasswordHash()})`);
    for (const policy of ['login.account', 'otp.verify.email', 'otp.send.email']) {
      const subject = policy === 'login.account' ? accountSubject(email) : sha(email);
      redisKeys.add(`rl:${policy}:${subject}`).add(`lock:${policy}:${subject}`);
    }
    redisKeys.add(otpCooldownKey(destinationHash('email', email)));
    return { id: row!.id, email };
  };

  const identities = (memberId: string) =>
    admin.db.execute<{ provider: string; linked_via: string; unlinked: boolean }>(sql`
      SELECT provider::text AS provider, linked_via, unlinked_at IS NOT NULL AS unlinked
        FROM oauth_identities WHERE user_id = ${memberId}::uuid ORDER BY linked_at`);

  const attempts = (sub: string) =>
    admin.db.execute<{ member: boolean; success: boolean; failure: string | null; method: string }>(
      sql`SELECT user_id IS NOT NULL AS member, success, failure_reason AS failure, method
            FROM login_attempts WHERE identifier_hash = ${Buffer.from(subjectHash(sub), 'hex')}
           ORDER BY id`,
    );

  beforeAll(async () => {
    database = createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    redis = new RedisClient(redisUrl!);
    const policies = createPolicyStore(postgresPolicySource(database));
    await policies.reload();
    rateLimits = { policies, limiter: createRedisRateLimiter(redis) };
    // P-1361: the run's default address starts with empty counters.
    for (const key of ipLimitKeys(IP)) await redis.del(key);
    app = appWith(true);
  });

  afterAll(async () => {
    const hashes = subs.map((sub) => sql`${Buffer.from(subjectHash(sub), 'hex')}`);
    if (hashes.length > 0) {
      await admin.db.execute(
        sql`DELETE FROM login_attempts WHERE identifier_hash IN (${sql.join(hashes, sql`, `)})`,
      );
    }
    if (emails.length > 0) {
      const list = sql.join(
        emails.map((e) => sql`${e}`),
        sql`, `,
      );
      const ids = sql`SELECT id FROM users WHERE email IN (${list})`;
      for (const table of [
        'login_attempts',
        'otp_challenges',
        'account_lockouts',
        'notifications',
      ]) {
        await admin.db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE user_id IN (${ids})`);
      }
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email IN (${list})`),
        adminUrl,
      );
    }
    for (const key of redisKeys) await redis.del(key);
    redis.close();
    await Promise.all([database.close(), admin.close()]);
  });

  test('P-0864 (GAP-MOD09-68): a device banned in A17 is refused at OAuth sign-in as device_unavailable', async () => {
    const deviceId = device();
    const unban = await banDevice(admin, fingerprintHash(deviceId)!);
    try {
      // Its own test address, so the run's `login.ip` budget is left to the tests after it.
      const ip = await freshIp();
      const res = await post(
        '/auth/oauth/google',
        { ...token('google', person()), intent: 'sign_in', device_id: deviceId },
        'ios',
        { 'cf-connecting-ip': ip },
      );
      const refused = { status: res.status, body: (await res.json()) as unknown };
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).toContain('device_unavailable');
    } finally {
      await unban();
    }
  });

  // P-1332 (TRX-1106): an address that is not one is stored as null, and the sign-up goes on.
  test('P-1332: sign-up with a malformed caller address; the device, session and attempt keep no address', async () => {
    // Five parts: it passes a character filter, but it is not an address.
    const bad = await cleared(`${nextIp()}.7`);
    const who = person();
    const res = await post(
      '/auth/oauth/google',
      {
        ...token('google', {
          sub: who.sub,
          email: who.email,
          email_verified: true,
          given_name: 'Ada',
        }),
        intent: 'sign_up',
        locale: 'fr',
        device_id: device(),
      },
      'ios',
      { 'cf-connecting-ip': bad },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'signed_in' });
    const [rows] = await admin.db.execute<Record<string, number>>(sql`
      WITH u AS (SELECT id FROM users WHERE email = ${who.email})
      SELECT (SELECT count(*)::int FROM devices WHERE user_id = (SELECT id FROM u)) AS devices,
             (SELECT count(last_ip)::int FROM devices WHERE user_id = (SELECT id FROM u)) AS device_ips,
             (SELECT count(*)::int FROM sessions WHERE user_id = (SELECT id FROM u)) AS sessions,
             (SELECT count(ip)::int FROM sessions WHERE user_id = (SELECT id FROM u)) AS session_ips`);
    expect(rows).toEqual({ devices: 1, device_ips: 0, sessions: 1, session_ips: 0 });
    const [attempt] = await admin.db.execute<{ attempts: number; ips: number }>(sql`
      SELECT count(*)::int AS attempts, count(ip)::int AS ips FROM login_attempts
       WHERE identifier_hash = ${Buffer.from(subjectHash(who.sub), 'hex')}`);
    expect(attempt).toEqual({ attempts: 1, ips: 0 });
  });

  test('sign-up with Google: the account at step 3, its identity, device and session', async () => {
    const who = person();
    const res = await oauth(
      'google',
      { sub: who.sub, email: who.email, email_verified: true, given_name: 'Ada', family_name: ' ' },
      { intent: 'sign_up', locale: 'fr' },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'signed_in',
      account_status: 'onboarding',
      onboarding_step: 3,
      new_device: false,
    });
    const [user] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT id::text AS id, status::text AS status, onboarding_step, signup_path::text AS path,
             locale::text AS locale, first_name, last_name,
             email_verified_at IS NOT NULL AS verified
        FROM users WHERE email = ${who.email}`);
    expect(user).toMatchObject({
      status: 'onboarding',
      onboarding_step: 3,
      path: 'google',
      locale: 'fr',
      first_name: 'Ada',
      last_name: null,
      verified: true,
    });
    const id = user!.id as string;
    expect([...(await identities(id))]).toEqual([
      { provider: 'google', linked_via: 'signup', unlinked: false },
    ]);
    const [rows] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT (SELECT name_shared FROM oauth_identities WHERE user_id = ${id}::uuid) AS shared,
             (SELECT auth_method FROM sessions WHERE user_id = ${id}::uuid) AS method,
             (SELECT trusted_at IS NULL FROM devices WHERE user_id = ${id}::uuid) AS untrusted`);
    expect(rows).toEqual({ shared: true, method: 'google', untrusted: true });
    expect([...(await attempts(who.sub))]).toEqual([
      { member: true, success: true, failure: null, method: 'google' },
    ]);
  });

  // MOD-03-API-followup-web-cookie-mode-remaining (P-0211; rule 28, TRX-145, closes GAP-MOD03-80):
  // Google and Apple sign-in, OB4 and S2 link answer the web app in cookie mode, as L1 and L3 do.
  test('web mode: sign-up, OB4 and link set the refresh cookie, answer no refresh token, and it refreshes', async () => {
    const WEB_OPTIONS: WebSessionOptions = {
      appEnv: 'staging',
      allowedOrigins: ['https://pay.example.test'],
    };
    const webApp = appWith(true, fetchKeys, WEB_OPTIONS);
    // An address of its own, so these calls stay out of the file's `login.ip` budget.
    const ip = await freshIp();
    const webHeaders = {
      'content-type': 'application/json',
      'x-client-platform': 'web',
      'cf-connecting-ip': ip,
      'x-client-mode': 'web',
      'x-csrf': '1',
      origin: 'https://pay.example.test',
    };
    const webPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      webApp.request(`/v1${path}`, {
        method: 'POST',
        headers: { ...webHeaders, ...headers },
        body: JSON.stringify(body),
      });
    const bearerPost = (path: string, body: unknown) =>
      webApp.request(`/v1${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-client-platform': 'web',
          'cf-connecting-ip': ip,
        },
        body: JSON.stringify(body),
      });
    // Google sign-in on this test's own address, so the file's `login.ip` budget is left alone.
    const viaOwn = async (claims: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const res = await bearerPost('/auth/oauth/google', {
        ...token('google', claims),
        intent: 'sign_in',
        device_id: device(),
        ...extra,
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (typeof body.link_token === 'string') redisKeys.add(linkTokenKey(body.link_token));
      if (typeof body.pending_token === 'string')
        redisKeys.add(pendingSignInKey(body.pending_token));
      return { status: res.status, body };
    };
    const cookieOf = (res: Response) =>
      /^__Host-mm_refresh=([^;]+);/.exec(res.headers.get('set-cookie') ?? '')?.[1];
    const inCookieMode = async (res: Response) => {
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('set-cookie')).toContain('HttpOnly');
      const text = await res.text();
      expect(text).not.toContain('refresh_token"');
      const cookie = cookieOf(res);
      expect(cookie).toBeString();
      return { body: JSON.parse(text) as Record<string, unknown>, cookie: cookie! };
    };

    for (const provider of ['google', 'apple'] as const) {
      const who = person();
      const body = {
        ...token(provider, { sub: who.sub, email: who.email, email_verified: true }),
        intent: 'sign_up',
        device_id: device(),
        locale: 'en',
      };
      // Without X-CSRF the call is refused before any work: the nonce is still good after.
      const noCsrf = await webPost(`/auth/oauth/${provider}`, body, { 'x-csrf': '' });
      expect(noCsrf.status).toBe(403);
      expect(((await noCsrf.json()) as { reason: string }).reason).toBe('csrf_failed');
      const { body: answer, cookie } = await inCookieMode(
        await webPost(`/auth/oauth/${provider}`, body),
      );
      expect(answer).toMatchObject({ status: 'signed_in', onboarding_step: 3 });
      const session = (await access.verify(answer.access_token as string))!.sessionId;
      // The cookie is the session's refresh token: the refresh reads it and rotates it.
      const refreshed = await webPost(
        '/auth/refresh',
        {},
        { cookie: `__Host-mm_refresh=${cookie}` },
      );
      expect(refreshed.status).toBe(200);
      expect(cookieOf(refreshed)).not.toBe(cookie);
      const next = (await refreshed.json()) as { access_token: string };
      expect((await access.verify(next.access_token))!.sessionId).toBe(session);
    }

    // OB4: a sign-up whose identity has an account signs it in, the session's token in the cookie.
    const who = person();
    const claims = { sub: who.sub, email: who.email, email_verified: true };
    await viaOwn(claims, { intent: 'sign_up', locale: 'en' });
    const [member] = await admin.db.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM users WHERE email = ${who.email}`,
    );
    const known = device();
    await admin.db.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform, trusted_at)
      VALUES (${member!.id}::uuid, ${Buffer.from(fingerprintHash(known)!, 'hex')}, 'web', now())`);
    const exists = await inCookieMode(
      await webPost('/auth/oauth/google', {
        ...token('google', claims),
        intent: 'sign_up',
        device_id: known,
        locale: 'en',
      }),
    );
    expect(exists.body.status).toBe('account_exists');
    expect(exists.body.session).toMatchObject({ status: 'signed_in', onboarding_step: 3 });
    expect(exists.body.session).not.toHaveProperty('refresh_token');

    // S2 link by password on a trusted browser: linked and signed in, by cookie.
    const linking = await signedUpMember();
    const browser = device();
    await admin.db.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform, trusted_at)
      VALUES (${linking.id}::uuid, ${Buffer.from(fingerprintHash(browser)!, 'hex')}, 'web', now())`);
    const linker = person(linking.email);
    // The link signs in the device of the sign-in that asked for it: here, the trusted browser,
    // asked in web mode, so the session it opens is a web one (P-0517).
    const asked = await webPost('/auth/oauth/google', {
      ...token('google', { sub: linker.sub, email: linking.email, email_verified: true }),
      intent: 'sign_in',
      device_id: browser,
    });
    const required = { body: (await asked.json()) as Record<string, unknown> };
    expect(required.body.status).toBe('link_required');
    redisKeys.add(linkTokenKey(required.body.link_token as string));
    const linked = await inCookieMode(
      await webPost('/auth/oauth/link', {
        link_token: required.body.link_token as string,
        password: PASSWORD,
      }),
    );
    expect(linked.body.status).toBe('signed_in');
    // P-0517: the link was asked for in web mode, so its session is a web session.
    expect(await access.verify(linked.body.access_token as string)).toMatchObject({
      clientKind: 'web',
    });
    expect([...(await identities(linking.id))]).toEqual([
      { provider: 'google', linked_via: 'link_password', unlinked: false },
    ]);

    // Bearer mode on the same server still answers the pair and sets no cookie, for sign-in and
    // for link alike.
    const signIn = await bearerPost('/auth/oauth/google', {
      ...token('google', claims),
      intent: 'sign_in',
      device_id: known,
    });
    expect(signIn.status).toBe(200);
    expect(signIn.headers.get('set-cookie')).toBeNull();
    expect(await signIn.json()).toHaveProperty('refresh_token');
    const other = await signedUpMember();
    const otherBrowser = device();
    await admin.db.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform, trusted_at)
      VALUES (${other.id}::uuid, ${Buffer.from(fingerprintHash(otherBrowser)!, 'hex')}, 'web', now())`);
    const otherLinker = person(other.email);
    const again = await viaOwn(
      { sub: otherLinker.sub, email: other.email, email_verified: true },
      { device_id: otherBrowser },
    );
    const bearerLink = await bearerPost('/auth/oauth/link', {
      link_token: again.body.link_token as string,
      password: PASSWORD,
    });
    expect(bearerLink.status).toBe(200);
    expect(bearerLink.headers.get('set-cookie')).toBeNull();
    expect(await bearerLink.json()).toHaveProperty('refresh_token');
  });

  test('web mode on a server without the cookie options is 503 before any work', async () => {
    const who = person();
    const body = {
      ...token('google', { sub: who.sub, email: who.email, email_verified: true }),
      intent: 'sign_up',
      device_id: device(),
      locale: 'en',
    };
    const res = await post('/auth/oauth/google', body, 'web', { 'x-client-mode': 'web' });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { reason: string }).reason).toBe('dependency_unavailable');
    expect([...(await attempts(who.sub))]).toEqual([]);
    // The nonce was not spent: the same token signs up in bearer mode.
    expect((await post('/auth/oauth/google', body, 'web')).status).toBe(200);
  });

  test('a nonce is spent once: the same token again is refused', async () => {
    const who = person();
    const signed = token('google', { sub: who.sub, email: who.email, email_verified: true });
    const body = { ...signed, intent: 'sign_in', device_id: device() };
    expect((await post('/auth/oauth/google', body)).status).toBe(200);
    const again = await post('/auth/oauth/google', body);
    expect(again.status).toBe(401);
    expect(((await again.json()) as { reason: string }).reason).toBe('provider_token_invalid');
  });

  test('P-1006: the module passes redisTimeoutMs to the nonce ledger: a nonce SET past it fails closed', async () => {
    const live = app;
    // Its own test address, so the run's `login.ip` budget is left to the tests after it.
    const ip = await freshIp();
    const signIn = async (claims: Record<string, unknown>) => {
      const res = await post(
        '/auth/oauth/google',
        { ...token('google', claims), intent: 'sign_in', device_id: device() },
        'ios',
        { 'cf-connecting-ip': ip },
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    try {
      // The SET answers 60 ms late: past the module's 20 ms, inside the ledger's coded 100 ms.
      app = appWith(true, fetchKeys, undefined, false, {
        redis: slowNonceRedis(redis, 60),
        timeoutMs: 20,
      });
      const slow = person();
      const refused = await signIn({
        sub: slow.sub,
        email: slow.email,
        email_verified: true,
      });
      // The ledger fails closed: the nonce cannot be checked, so nothing is signed in.
      expect([refused.status, refused.body.reason]).toEqual([503, 'dependency_unavailable']);
      // Positive control: the same delay under a 1 s timeout spends the nonce.
      app = appWith(true, fetchKeys, undefined, false, {
        redis: slowNonceRedis(redis, 60),
        timeoutMs: 1000,
      });
      const control = person();
      const res = await signIn({
        sub: control.sub,
        email: control.email,
        email_verified: true,
      });
      expect(res).toEqual({ status: 200, body: { status: 'not_linked' } });
    } finally {
      app = live;
    }
  });

  test('the identity signs its member in; a sign-up with it is OB4 account_exists', async () => {
    const who = person();
    const claims = { sub: who.sub, email: who.email, email_verified: true };
    await oauth('google', claims, { intent: 'sign_up', locale: 'en' });
    const [member] = await admin.db.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM users WHERE email = ${who.email}`,
    );
    // The sign-up device is not trusted, so a sign-in on it is challenged (rule 11).
    const challenged = await oauth('google', claims);
    expect(challenged.body).toMatchObject({
      status: 'device_confirmation_required',
      channels: ['email'],
    });
    await admin.db.execute(
      sql`UPDATE devices SET trusted_at = now() WHERE user_id = ${member!.id}::uuid`,
    );
    const known = device();
    await admin.db.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform, trusted_at)
      VALUES (${member!.id}::uuid, ${Buffer.from(fingerprintHash(known)!, 'hex')}, 'ios', now())`);
    const signedIn = await oauth('google', claims, { device_id: known });
    expect(signedIn.body).toMatchObject({
      status: 'signed_in',
      account_status: 'onboarding',
      onboarding_step: 3,
    });
    const exists = await oauth('google', claims, { intent: 'sign_up', device_id: known });
    expect(exists.status).toBe(200);
    expect(exists.body).toMatchObject({
      status: 'account_exists',
      session: { status: 'signed_in', onboarding_step: 3 },
    });
    const [used] = await admin.db.execute<{ used: boolean }>(sql`
      SELECT last_used_at IS NOT NULL AS used FROM oauth_identities
       WHERE user_id = ${member!.id}::uuid`);
    expect(used!.used).toBe(true);
  });

  test('no identity and no account: not_linked, recorded without a member', async () => {
    const who = person();
    const res = await oauth('google', { sub: who.sub, email: who.email, email_verified: true });
    expect(res).toEqual({ status: 200, body: { status: 'not_linked' } });
    expect([...(await attempts(who.sub))]).toEqual([
      { member: false, success: false, failure: 'not_linked', method: 'google' },
    ]);
  });

  test('S2 by password: link_required, a wrong password counts, the right one links', async () => {
    const member = await signedUpMember();
    const who = person(member.email);
    const res = await oauth('google', { sub: who.sub, email: member.email, email_verified: true });
    expect(res.body).toMatchObject({ status: 'link_required', proofs: ['password', 'code'] });
    expect(res.body.email_hint).not.toContain(member.email.split('@')[0]);
    const linkToken = res.body.link_token as string;

    const wrong = await post('/auth/oauth/link', { link_token: linkToken, password: 'nope' });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { reason: string }).reason).toBe('invalid_credentials');
    expect([...(await identities(member.id))]).toEqual([]);

    const linked = await post('/auth/oauth/link', { link_token: linkToken, password: PASSWORD });
    expect(linked.status).toBe(200);
    const body = (await linked.json()) as { status: string; pending_token?: string };
    // A device the member never confirmed is challenged after linking, as for any sign-in.
    expect(body.status).toBe('device_confirmation_required');
    redisKeys.add(pendingSignInKey(body.pending_token!));
    expect([...(await identities(member.id))]).toEqual([
      { provider: 'google', linked_via: 'link_password', unlinked: false },
    ]);
    // The token is spent once.
    const again = await post('/auth/oauth/link', { link_token: linkToken, password: PASSWORD });
    expect(again.status).toBe(401);
    // Now the identity signs the member in by `sub`.
    expect(
      (await oauth('google', { sub: who.sub, email: member.email, email_verified: true })).body
        .status,
    ).toBe('device_confirmation_required');
  });

  test('TRX-182: S2 carries the cleaned model, system and edge city to the linked device', async () => {
    // P-0316: the pending link keeps what the route cleaned, so the device the link opens on has
    // it, as every other sign-in's does. A deployment that trusts the edge's city.
    const saved = app;
    app = appWith(true, fetchKeys, undefined, true);
    try {
      const member = await signedUpMember();
      const who = person(member.email);
      const deviceId = device();
      const res = await post(
        '/auth/oauth/google',
        {
          ...token('google', { sub: who.sub, email: member.email, email_verified: true }),
          intent: 'sign_in',
          device_id: deviceId,
          device: { model: ' Pixel\u200b 9 <i>Pro</i>\n', os_version: ' 16 ' },
        },
        'android',
        { 'cf-ipcity': Buffer.from('Málaga', 'utf8').toString('latin1') },
      );
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.status).toBe('link_required');
      const linkToken = body.link_token as string;
      redisKeys.add(linkTokenKey(linkToken));
      // Redis holds the cleaned values, never the raw ones.
      const held = JSON.parse(String(await redis.send('GET', [linkTokenKey(linkToken)]))) as {
        device: Record<string, unknown>;
      };
      expect(held.device).toMatchObject({
        model: 'Pixel 9 i Pro /i',
        osVersion: '16',
        city: 'Málaga',
      });

      const linked = await post('/auth/oauth/link', { link_token: linkToken, password: PASSWORD });
      expect(linked.status).toBe(200);
      const answer = (await linked.json()) as { pending_token?: string };
      if (answer.pending_token) redisKeys.add(pendingSignInKey(answer.pending_token));
      const [stored] = await admin.db.execute<Record<string, string | null>>(sql`
        SELECT model, os_version, last_city FROM devices
         WHERE user_id = ${member.id}::uuid
           AND fingerprint_hash = ${Buffer.from(fingerprintHash(deviceId)!, 'hex')}`);
      expect(stored).toEqual({ model: 'Pixel 9 i Pro /i', os_version: '16', last_city: 'Málaga' });
    } finally {
      app = saved;
    }
  });

  // P-0517: a link stored before the change has no device kind; the session it opens is app, the
  // safe side, in its row and its token.
  test('P-0517: a link token stored without a kind signs in as an app session', async () => {
    // An address of its own, so these calls stay out of the file's `login.ip` budget.
    const ip = await freshIp();
    const own = { 'cf-connecting-ip': ip };
    const member = await signedUpMember();
    const who = person(member.email);
    const deviceId = device();
    await admin.db.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform, trusted_at)
      VALUES (${member.id}::uuid, ${Buffer.from(fingerprintHash(deviceId)!, 'hex')}, 'android', now())`);
    const res = await post(
      '/auth/oauth/google',
      {
        ...token('google', { sub: who.sub, email: member.email, email_verified: true }),
        intent: 'sign_in',
        device_id: deviceId,
      },
      'android',
      own,
    );
    const linkToken = ((await res.json()) as { link_token: string }).link_token;
    redisKeys.add(linkTokenKey(linkToken));
    const key = linkTokenKey(linkToken);
    const held = JSON.parse(String(await redis.send('GET', [key]))) as {
      device: Record<string, unknown>;
    };
    expect(held.device.clientKind).toBe('app');
    delete held.device.clientKind;
    await redis.send('SET', [key, JSON.stringify(held), 'KEEPTTL']);

    const linked = await post(
      '/auth/oauth/link',
      { link_token: linkToken, password: PASSWORD },
      'android',
      own,
    );
    expect(linked.status).toBe(200);
    const body = (await linked.json()) as { status: string; access_token: string };
    expect(body.status).toBe('signed_in');
    const principal = (await access.verify(body.access_token))!;
    expect(principal.clientKind).toBe('app');
    const [row] = await admin.db.execute<{ kind: string }>(
      sql`SELECT client_kind AS kind FROM sessions WHERE id = ${principal.sessionId}::uuid`,
    );
    expect(row?.kind).toBe('app');
  });

  test('S2 by e-mail code: link/start sends it, a wrong code counts, the right one links', async () => {
    const member = await signedUpMember();
    const who = person(member.email);
    const res = await oauth('google', { sub: who.sub, email: member.email, email_verified: true });
    const linkToken = res.body.link_token as string;
    // No code asked for yet.
    const early = await post('/auth/oauth/link', { link_token: linkToken, code: '123456' });
    expect(early.status).toBe(410);

    const start = await post('/auth/oauth/link/start', { link_token: linkToken });
    expect(start.status).toBe(202);
    expect(sent.at(-1)).toMatchObject({ to: member.email, purpose: 'link_provider' });
    const code = sent.at(-1)!.code;
    const wrong = await post('/auth/oauth/link', {
      link_token: linkToken,
      code: code === '000000' ? '000001' : '000000',
    });
    expect(wrong.status).toBe(422);
    expect(((await wrong.json()) as { reason: string }).reason).toBe('code_wrong');
    const linked = await post('/auth/oauth/link', { link_token: linkToken, code });
    expect(linked.status).toBe(200);
    const body = (await linked.json()) as { pending_token?: string };
    if (body.pending_token) redisKeys.add(pendingSignInKey(body.pending_token));
    expect([...(await identities(member.id))]).toEqual([
      { provider: 'google', linked_via: 'link_email_code', unlinked: false },
    ]);
  });

  test('a link token takes only the code sent for it, never the code of another link', async () => {
    const member = await signedUpMember();
    const google = person(member.email);
    const tokenA = (
      await oauth('google', { sub: google.sub, email: member.email, email_verified: true })
    ).body.link_token as string;
    expect((await post('/auth/oauth/link/start', { link_token: tokenA })).status).toBe(202);
    // A's challenge has used its five sends; a second link (Apple, same address) then starts a
    // new challenge with its own code.
    await admin.db.execute(sql`
      UPDATE otp_challenges SET sends = 5
       WHERE user_id = ${member.id}::uuid AND purpose = 'link_provider'`);
    await redis.del(otpCooldownKey(destinationHash('email', member.email)));
    const apple = person(member.email);
    const tokenB = (
      await oauth('apple', {
        sub: apple.sub,
        email: member.email,
        email_verified: 'true',
        is_private_email: 'false',
      })
    ).body.link_token as string;
    expect((await post('/auth/oauth/link/start', { link_token: tokenB })).status).toBe(202);
    const codeB = sent.at(-1)!.code;

    const crossed = await post('/auth/oauth/link', { link_token: tokenA, code: codeB });
    expect(crossed.status).toBe(410);
    expect(((await crossed.json()) as { reason: string }).reason).toBe('code_expired');
    expect([...(await identities(member.id))]).toEqual([]);
  });

  test('a password retired by "It wasn\'t me" cannot link: code only, and it counts', async () => {
    const member = await signedUpMember();
    await admin.db.execute(sql`
      UPDATE password_credentials SET must_change = true WHERE user_id = ${member.id}::uuid`);
    const who = person(member.email);
    const res = await oauth('google', { sub: who.sub, email: member.email, email_verified: true });
    expect(res.body).toMatchObject({ status: 'link_required', proofs: ['code'] });

    const tried = await post('/auth/oauth/link', {
      link_token: res.body.link_token,
      password: PASSWORD,
    });
    expect(tried.status).toBe(401);
    expect(((await tried.json()) as { reason: string }).reason).toBe('invalid_credentials');
    // Counted as a wrong password toward the sign-in pause (rule 8).
    const rows = await admin.db.execute<{ failure: string | null; method: string }>(sql`
      SELECT failure_reason AS failure, method FROM login_attempts
       WHERE user_id = ${member.id}::uuid AND success = false`);
    expect([...rows]).toEqual([{ failure: 'invalid_credentials', method: 'password' }]);
    expect(await redis.exists(`rl:login.account:${accountSubject(member.email)}`)).toBe(true);
    expect([...(await identities(member.id))]).toEqual([]);
  });

  test('an unknown or spent link token is 401 on both link routes', async () => {
    const junk = 'x'.repeat(43);
    expect((await post('/auth/oauth/link/start', { link_token: junk })).status).toBe(401);
    expect((await post('/auth/oauth/link', { link_token: junk, password: 'p' })).status).toBe(401);
  });

  test('a provider-only account offers the code alone', async () => {
    const google = person();
    await oauth(
      'google',
      { sub: google.sub, email: google.email, email_verified: true },
      { intent: 'sign_up', locale: 'en' },
    );
    const apple = person(google.email);
    const res = await oauth('apple', {
      sub: apple.sub,
      email: google.email,
      email_verified: 'true',
      is_private_email: 'false',
    });
    expect(res.body).toMatchObject({ status: 'link_required', proofs: ['code'] });
  });

  test('Apple: a private-relay address matches by sub only; the shared name is kept', async () => {
    const member = await signedUpMember(`${fresh('relay')}@privaterelay.appleid.com`);
    const who = person(member.email);
    const claims = {
      sub: who.sub,
      email: member.email,
      email_verified: 'true',
      is_private_email: 'true',
    };
    expect((await oauth('apple', claims)).body).toEqual({ status: 'not_linked' });
    // A sign-up cannot take the address an account already has.
    const taken = await oauth('apple', claims, { intent: 'sign_up', locale: 'en' });
    expect(taken.status).toBe(409);

    const fresher = person(`${fresh('relay')}@privaterelay.appleid.com`);
    const res = await oauth(
      'apple',
      { ...claims, sub: fresher.sub, email: fresher.email },
      { intent: 'sign_up', locale: 'en', name: { first: '  Grace ', last: 'x'.repeat(41) } },
    );
    expect(res.body).toMatchObject({ status: 'signed_in', onboarding_step: 3 });
    const [row] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT u.first_name, u.last_name, u.signup_path::text AS path, o.is_private_relay,
             o.name_shared
        FROM users u JOIN oauth_identities o ON o.user_id = u.id
       WHERE u.email = ${fresher.email}`);
    expect(row).toEqual({
      first_name: 'Grace',
      last_name: null,
      path: 'apple',
      is_private_relay: true,
      name_shared: true,
    });
  });

  test('sign-up needs a verified e-mail and a locale (GAP-MOD03-66)', async () => {
    const who = person();
    const unverified = await oauth(
      'google',
      { sub: who.sub, email: who.email, email_verified: false },
      { intent: 'sign_up', locale: 'en' },
    );
    expect(unverified.status).toBe(422);
    expect(unverified.body.errors).toEqual([
      expect.objectContaining({ path: 'id_token', code: 'provider_email_unverified' }),
    ]);
    const noLocale = await oauth(
      'google',
      { sub: who.sub, email: who.email, email_verified: true },
      { intent: 'sign_up' },
    );
    expect(noLocale.status).toBe(422);
    expect(noLocale.body.errors).toEqual([
      expect.objectContaining({ path: 'locale', code: 'required' }),
    ]);
  });

  test('an account with another Google identity: not_linked, or 409 for a sign-up', async () => {
    const first = person();
    await oauth(
      'google',
      { sub: first.sub, email: first.email, email_verified: true },
      { intent: 'sign_up', locale: 'en' },
    );
    const second = person(first.email);
    const claims = { sub: second.sub, email: first.email, email_verified: true };
    expect((await oauth('google', claims)).body).toEqual({ status: 'not_linked' });
    const conflict = await oauth('google', claims, { intent: 'sign_up', locale: 'en' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.reason).toBe('provider_conflict');
  });

  test('relinking an unlinked identity brings its row back (GAP-MOD03-30)', async () => {
    const member = await signedUpMember();
    const who = person(member.email);
    const claims = { sub: who.sub, email: member.email, email_verified: true };
    const first = await oauth('google', claims);
    await post('/auth/oauth/link', { link_token: first.body.link_token, password: PASSWORD });
    await admin.db.execute(sql`
      UPDATE oauth_identities SET unlinked_at = now() WHERE user_id = ${member.id}::uuid`);
    const second = await oauth('google', claims);
    expect(second.body.status).toBe('link_required');
    await post('/auth/oauth/link', { link_token: second.body.link_token, password: PASSWORD });
    expect([...(await identities(member.id))]).toEqual([
      { provider: 'google', linked_via: 'link_password', unlinked: false },
    ]);
  });

  test('sign-up gates: registration closed, age gate, integrity', async () => {
    const who = person();
    const claims = { sub: who.sub, email: who.email, email_verified: true };
    registrationOpen = false;
    try {
      const closed = await oauth('google', claims, { intent: 'sign_up', locale: 'en' });
      expect([closed.status, closed.body.reason]).toEqual([403, 'registration_closed']);
    } finally {
      registrationOpen = true;
    }
    const blocked = device();
    const hash = Buffer.from(fingerprintHash(blocked)!, 'hex');
    await admin.db.execute(sql`
      INSERT INTO age_gate_blocks (device_hash, blocked_until)
      VALUES (${hash}, now() + interval '1 day')`);
    try {
      const gated = await oauth('google', claims, {
        intent: 'sign_up',
        locale: 'en',
        device_id: blocked,
      });
      expect([gated.status, gated.body.reason]).toEqual([403, 'age_gate_blocked']);
    } finally {
      await admin.db.execute(sql`DELETE FROM age_gate_blocks WHERE device_hash = ${hash}`);
    }
    const failed = await oauth('google', claims, { integrity_token: 'local:failed' });
    expect([failed.status, failed.body.reason]).toEqual([403, 'integrity_failed']);
    expect([...(await attempts(who.sub))].at(-1)).toEqual({
      member: false,
      success: false,
      failure: 'integrity_failed',
      method: 'google',
    });
  });

  test('a token for another audience is refused; keys out of reach are provider_error', async () => {
    const who = person();
    const res = await post('/auth/oauth/google', {
      ...token('google', { sub: who.sub }, { aud: 'someone-else' }),
      intent: 'sign_in',
      device_id: device(),
    });
    expect(res.status).toBe(401);
    // Android's client id is accepted; the keys are cached by now, so take them away first.
    const android = await post('/auth/oauth/google', {
      ...token('google', { sub: who.sub }, { aud: 'android-client' }),
      intent: 'sign_in',
      device_id: device(),
    });
    expect(android.status).toBe(200);

    // A fresh key cache whose fetch fails.
    const apple = person();
    const live = app;
    app = appWith(true, keysDown);
    try {
      const down = await oauth('apple', { sub: apple.sub });
      expect([down.status, down.body.reason]).toEqual([502, 'provider_error']);
    } finally {
      app = live;
    }
    expect([...(await attempts(apple.sub))]).toEqual([
      { member: false, success: false, failure: 'provider_error', method: 'apple' },
    ]);
  });

  test('without the module every route answers 503', async () => {
    const bare = appWith(false);
    for (const path of ['google', 'apple', 'link/start', 'link']) {
      const res = await bare.request(`/v1/auth/oauth/${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-client-platform': 'web',
          'cf-connecting-ip': IP,
        },
        body: JSON.stringify(
          path.startsWith('link')
            ? { link_token: 'x'.repeat(43), password: 'p' }
            : { ...token('google', {}), intent: 'sign_in', device_id: device() },
        ),
      });
      expect({ path, status: res.status }).toEqual({ path, status: 503 });
    }
  });
});

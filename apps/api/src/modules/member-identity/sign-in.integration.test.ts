import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest, withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync, randomInt } from 'node:crypto';
import {
  createMemberGuards,
  createRedisSessionDenyList,
  sessionDenyKey,
} from '../../platform/auth';
import { edgeCity, requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { hashPassword } from '../../platform/passwords';
import { DEFAULT_DOWNLOAD_URL_SECONDS } from '../../platform/storage';
import {
  createMemberDeletion,
  createMemberExports,
  mountMemberDeletionRoutes,
  mountMemberExportRoutes,
  postgresMemberDeletionStore,
  postgresMemberExportStore,
} from '../privacy';
import {
  createPolicyStore,
  createRedisRateLimiter,
  ipCounterKey,
  postgresPolicySource,
  rateLimitKeys,
  type RateLimits,
} from '../../platform/rate-limit';
import type { CodeEmailSender } from './application/credential-ports';
import { accountIpSubject, accountSubject } from './application/lockout-service';
import { runStuffing } from '../../cli/stuffing-run/run';
import { readDetectionsSince, readRunSettings } from '../../cli/stuffing-run/settings';
import type { CodePhoneSender, MemberSignInDeps } from './application/member-sign-in';
import type { SimSwapSignal } from './application/sim-swap';
import { destinationHash, OTP_VERIFY_IP_POLICY } from './domain/otp';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  createCredentialCore,
  createPasswordChange,
  createSessionTokens,
  createSignInModule,
  mountAccountRoutes,
  mountSignInRoutes,
  mountTokenRoutes,
  pendingSignInKey,
  reauthKey,
  type SessionTokens,
  webSessionGuard,
  type WebSessionOptions,
} from './index';
import { postgresAccountStatus } from './infrastructure/account-status';
import { localIntegrityVerifier, otpCooldownKey } from './infrastructure/credential-adapters';

// Integration: MOD-03-API-04 through the HTTP routes, on the local PostgreSQL and Redis
// (`pnpm services:up`, `pnpm db:migrate`). Every member is made for this run and deleted after it,
// with every row and key it left; the seeded config and policy rows are only read.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Sign-in tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI');
}

const moduleLogger = createLogger('error');
const logger = moduleLogger;
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const PASSWORD = 'a synthetic sign-in passphrase';
/**
 * A number per run in Ofcom's drama range (+44 7700 900000 to 900999, never assigned), so its
 * OTP cooldown in the shared Redis and the one-account index belong to this run alone.
 */
const PHONE = `+447700900${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;
/** A test address per run (RFC 2544 benchmark range), so `login.ip` counts this run alone. */
const IP = `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;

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
const ipLimitKeys = (ip: string) =>
  ['login.ip', OTP_VERIFY_IP_POLICY].flatMap((policy) => {
    const { counter, lock } = rateLimitKeys(policy, sha(ipCounterKey(ip)));
    return [counter, lock];
  });

/** The codes the fake senders were asked to send, newest last. */
const sent: { to: string; code: string; purpose: string; channel: string }[] = [];
const emailSender: CodeEmailSender = {
  send: (input) => {
    sent.push({ to: input.to, code: input.code, purpose: input.purpose, channel: 'email' });
    return Promise.resolve();
  },
};
const phoneSender: CodePhoneSender = {
  send: (input) => {
    sent.push({ to: input.to, code: input.code, purpose: input.purpose, channel: input.channel });
    return Promise.resolve();
  },
};
const lastCode = () => sent.at(-1)!.code;
const otherCode = (code: string) => (code === '000000' ? '000001' : '000000');

/** One argon2 hash of the test password for every fixture in this file: each hash costs
 * ~130 ms, and no test here tells two records apart by their hash. */
let passwordHashOnce: Promise<string> | undefined;
const sharedPasswordHash = () => (passwordHashOnce ??= hashPassword(PASSWORD));

describe.skipIf(!ready)('member sign-in through the routes (MOD-03-API-04)', () => {
  let database: Database;
  let admin: Database;
  let redis: RedisClient;
  let rateLimits: RateLimits;
  const members: string[] = [];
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
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const access = createAccessTokens(
    accessTokenKeysFromEnv({
      JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    })!,
    accessTokenIssuer('local'),
  );

  /** The app with the module, with or without code senders; `failing` makes a Redis step reject. */
  const appWith = (
    senders: MemberSignInDeps['senders'],
    failing: Partial<Pick<SessionTokens, 'deny' | 'openReauthWindow'>> = {},
    logger = moduleLogger,
    {
      appEnv = 'local',
      simSwap,
      web,
      trustEdgeCity = false,
    }: {
      appEnv?: string;
      simSwap?: SimSwapSignal;
      web?: WebSessionOptions;
      trustEdgeCity?: boolean;
    } = {},
  ) => {
    const sessions = { ...createSessionTokens({ database, redis, access, logger }), ...failing };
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
      redis,
      core,
      sessions,
      logger,
      senders,
      appEnv,
      ...(simSwap ? { simSwap } : {}),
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
    mountSignInRoutes(v1, { guards, rateLimits, signIn, ...(web ? { web } : {}) });
    // PUT /v1/me/password (MOD-03-API-08, GAP-MOD03-76) on the same module: re-auth's check.
    const passwordChange = createPasswordChange({
      database,
      checkCurrent: (memberId, password) => signIn.checkPassword(memberId, password),
      newPassword: core.newPassword,
      tokens: sessions,
      logger,
    });
    mountAccountRoutes(v1, { guards, passwordChange });
    // POST /v1/me/export (MOD-16-API-03): M+, and open to suspended and banned (TRX-005), so a
    // re-auth window is what lets those members export (GAP-MOD03-113).
    mountMemberExportRoutes(v1, {
      guards,
      rateLimits,
      idempotency: createMemoryIdempotencyStore(),
      exports: createMemberExports({
        store: postgresMemberExportStore(database),
        sign: null,
        linkSeconds: DEFAULT_DOWNLOAD_URL_SECONDS,
      }),
    });
    // POST /v1/me/deletion (MOD-16-API-04): M+, and the guard lets suspended and banned through,
    // so the database's answer for them (409 deletion_state) is checked after a real re-auth.
    mountMemberDeletionRoutes(v1, {
      guards,
      idempotency: createMemoryIdempotencyStore(),
      deletion: createMemberDeletion({
        store: postgresMemberDeletionStore(database, (tx, input) => sessions.revoke(tx, input)),
        sessions,
        logger,
      }),
    });
    app.route('/', v1);
    return app;
  };
  let app: ReturnType<typeof appWith>;

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`/v1${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-platform': 'ios',
        'cf-connecting-ip': IP,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  let n = 0;
  /** A member with a password; `status` defaults to active. */
  const newMember = async (status = 'active') => {
    n += 1;
    const email = `signin.${run}.${n}@example.test`;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, email_verified_at)
      VALUES (${email}, 'Synthetic', ${status}::account_status_t, 10, now())
      RETURNING id::text AS id`);
    const id = row!.id;
    members.push(id);
    await admin.db.execute(sql`
      INSERT INTO password_credentials (user_id, password_hash)
      VALUES (${id}::uuid, ${await sharedPasswordHash()})`);
    for (const policy of ['login.account', 'otp.verify.email', 'otp.send.email']) {
      const subject = policy === 'login.account' ? accountSubject(email) : sha(email);
      redisKeys.add(`rl:${policy}:${subject}`).add(`lock:${policy}:${subject}`);
    }
    redisKeys.add(otpCooldownKey(destinationHash('email', email)));
    return { id, email };
  };

  const login = (email: string, deviceId: string, extra: Record<string, unknown> = {}) =>
    post('/auth/password/login', { email, password: PASSWORD, device_id: deviceId, ...extra });

  const trackPending = (token: string) => redisKeys.add(pendingSignInKey(token));

  /** Signs in on a new device through L1, L2 and L3; returns the signed-in body. */
  /** `from`: other request headers, e.g. a test's own address so `login.ip` counts it apart. */
  const signInNewDevice = async (
    email: string,
    deviceId: string,
    from: Record<string, string> = {},
  ) => {
    const first = (await (
      await post('/auth/password/login', { email, password: PASSWORD, device_id: deviceId }, from)
    ).json()) as { pending_token: string };
    trackPending(first.pending_token);
    // One code per address a minute (rule 6): a second device in the same test starts fresh.
    await redis.del(otpCooldownKey(destinationHash('email', email)));
    expect((await post('/auth/device/start', { ...first, channel: 'email' }, from)).status).toBe(
      202,
    );
    const verified = await post(
      '/auth/device/verify',
      { pending_token: first.pending_token, code: lastCode() },
      from,
    );
    expect(verified.status).toBe(200);
    const body = (await verified.json()) as { access_token: string; status: string };
    const { sessionId } = (await access.verify(body.access_token))!;
    redisKeys.add(reauthKey(sessionId)).add(sessionDenyKey(sessionId));
    return { ...body, sessionId };
  };

  beforeAll(async () => {
    database = createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    redis = new RedisClient(redisUrl!);
    const policies = createPolicyStore(postgresPolicySource(database));
    await policies.reload();
    rateLimits = { policies, limiter: createRedisRateLimiter(redis) };
    // P-1361: the run's default address starts with empty counters.
    for (const key of ipLimitKeys(IP)) await redis.del(key);
    // The run's number is one of 1,000, so an earlier run may have used it within the hour: its
    // code counters and cool-down start empty as well.
    for (const key of [
      otpCooldownKey(destinationHash('sms', PHONE)),
      `rl:otp.send:${sha(PHONE)}`,
      `lock:otp.verify.sms:${sha(PHONE)}`,
      `rl:otp.verify.sms:${sha(PHONE)}`,
    ]) {
      await redis.del(key);
    }
    app = appWith({ email: emailSender, phone: phoneSender });
  });

  afterAll(async () => {
    if (members.length > 0) {
      const ids = sql.join(
        members.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
      await admin.db.execute(sql`DELETE FROM login_attempts WHERE user_id IN (${ids})`);
      await admin.db.execute(sql`DELETE FROM otp_challenges WHERE user_id IN (${ids})`);
      await admin.db.execute(sql`DELETE FROM account_lockouts WHERE user_id IN (${ids})`);
      await admin.db.execute(sql`DELETE FROM notifications WHERE user_id IN (${ids})`);
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE id IN (${ids})`),
        adminUrl,
      );
    }
    await admin.db.execute(
      sql`DELETE FROM login_attempts WHERE identifier_hash = ${Buffer.from(accountSubject(`nobody.${run}@example.test`), 'hex')}`,
    );
    for (const key of redisKeys) await redis.del(key);
    redis.close();
    await Promise.all([database.close(), admin.close()]);
  });

  const attempts = async (memberId: string) => [
    ...(await admin.db.execute<{ success: boolean; failure: string | null; method: string }>(sql`
      SELECT success, failure_reason AS failure, method FROM login_attempts
       WHERE user_id = ${memberId}::uuid ORDER BY id`)),
  ];

  test('an unknown address and a wrong password give the same 401, each recorded', async () => {
    const { id, email } = await newMember();
    const nobody = await login(`nobody.${run}@example.test`, `device-${run}-a`);
    expect(nobody.status).toBe(401);
    expect(((await nobody.json()) as { reason: string }).reason).toBe('invalid_credentials');
    const wrong = await post('/auth/password/login', {
      email,
      password: 'not the passphrase',
      device_id: `device-${run}-a`,
    });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { reason: string }).reason).toBe('invalid_credentials');
    expect(await attempts(id)).toEqual([
      { success: false, failure: 'invalid_credentials', method: 'password' },
    ]);
  });

  test('five wrong passwords pause the account; the right one then answers 423 too', async () => {
    const { id, email } = await newMember();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await post('/auth/password/login', {
        email,
        password: `wrong ${i}`,
        device_id: `device-${run}-b`,
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 423]);
    const right = await login(email, `device-${run}-b`);
    expect(right.status).toBe(423);
    expect(((await right.json()) as { until?: string }).until).toBeString();
    const rows = await attempts(id);
    expect(rows.map((r) => r.failure)).toEqual([
      'invalid_credentials',
      'invalid_credentials',
      'invalid_credentials',
      'invalid_credentials',
      'locked',
      'locked',
    ]);
  }, 30_000);

  test('an unseen device needs the code; L3 trusts it, opens the session and queues N18', async () => {
    const { id, email } = await newMember();
    const device = `device-${run}-c`;
    const first = await login(email, device);
    expect(first.status).toBe(200);
    const pending = (await first.json()) as {
      status: string;
      pending_token: string;
      channels: string[];
    };
    trackPending(pending.pending_token);
    expect(pending.status).toBe('device_confirmation_required');
    expect(pending.channels).toEqual(['email']);
    expect(await attempts(id)).toEqual([]);

    // A phone channel is not open without a verified number.
    const sms = await post('/auth/device/start', {
      pending_token: pending.pending_token,
      channel: 'sms',
    });
    expect(sms.status).toBe(422);
    expect(((await sms.json()) as { reason: string }).reason).toBe('channel_unavailable');

    const started = await post('/auth/device/start', {
      pending_token: pending.pending_token,
      channel: 'email',
    });
    expect(started.status).toBe(202);
    expect(sent.at(-1)).toMatchObject({ to: email, purpose: 'new_device', channel: 'email' });

    const wrong = await post('/auth/device/verify', {
      pending_token: pending.pending_token,
      code: otherCode(lastCode()),
    });
    expect(wrong.status).toBe(422);

    const verified = await post('/auth/device/verify', {
      pending_token: pending.pending_token,
      code: lastCode(),
    });
    expect(verified.status).toBe(200);
    expect(verified.headers.get('cache-control')).toBe('no-store');
    const body = (await verified.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'signed_in',
      token_type: 'Bearer',
      account_status: 'active',
      onboarding_step: 10,
      new_device: true,
      // TRX-197: the device just confirmed; this request named no model and no city.
      device: { name: null, city: null },
    });

    const [deviceRow] = await admin.db.execute<{ trusted: boolean; verdict: string }>(sql`
      SELECT trusted_at IS NOT NULL AS trusted, integrity_verdict AS verdict FROM devices
       WHERE user_id = ${id}::uuid AND fingerprint_hash = ${Buffer.from(sha(device), 'hex')}`);
    expect(deviceRow).toEqual({ trusted: true, verdict: 'unavailable' });
    const [challenge] = await admin.db.execute<{
      confirmed: boolean;
      alerted: boolean;
      answer: string;
      otp: boolean;
    }>(sql`
      SELECT confirmed_at IS NOT NULL AS confirmed, alert_email_sent_at IS NOT NULL AS alerted,
             answer::text AS answer, otp_challenge_id IS NOT NULL AS otp
        FROM new_device_challenges WHERE user_id = ${id}::uuid`);
    expect(challenge).toEqual({ confirmed: true, alerted: true, answer: 'pending', otp: true });
    const n18 = await admin.db.execute<{ params: Record<string, unknown> }>(sql`
      SELECT params FROM notifications
       WHERE user_id = ${id}::uuid AND template_code = 'N18'`);
    expect(n18.length).toBeGreaterThan(0);
    // The request names no model and no city: N18's copy gets the fallbacks (P-0309), never a
    // missing or null argument, which delivery could not render.
    for (const row of n18) {
      expect(row.params).toMatchObject({
        platform: 'ios',
        device: 'An iPhone',
        city: 'an unknown place',
      });
    }
    const [session] = await admin.db.execute<{ method: string; device: boolean }>(sql`
      SELECT auth_method AS method, device_id IS NOT NULL AS device FROM sessions
       WHERE user_id = ${id}::uuid`);
    expect(session).toEqual({ method: 'password', device: true });
    expect(await attempts(id)).toEqual([{ success: true, failure: null, method: 'password' }]);

    // The pending token is spent.
    const again = await post('/auth/device/verify', {
      pending_token: pending.pending_token,
      code: lastCode(),
    });
    expect(again.status).toBe(401);

    // The device is trusted now: the next sign-in opens a session at once.
    const trusted = await login(email, device);
    expect(trusted.status).toBe(200);
    expect(await trusted.json()).toMatchObject({ status: 'signed_in', new_device: false });
  });

  describe('new-device channels without a SIM-swap vendor (GAP-MOD03-77)', () => {
    /** A member with a verified number; `emailVerified` false clears the e-mail's check. */
    const phoneMember = async (emailVerified: boolean) => {
      const member = await newMember();
      await admin.db.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country, number_type, verified_at,
                                   verified_channel)
        VALUES (${member.id}::uuid, ${PHONE}, 'GB', 'mobile', now(), 'sms')`);
      if (!emailVerified) {
        await admin.db.execute(sql`
          UPDATE users SET email_verified_at = NULL WHERE id = ${member.id}::uuid`);
      }
      redisKeys
        .add(otpCooldownKey(destinationHash('sms', PHONE)))
        .add(`rl:otp.send:${sha(PHONE)}`)
        .add(`lock:otp.verify.sms:${sha(PHONE)}`)
        .add(`rl:otp.verify.sms:${sha(PHONE)}`);
      return member;
    };
    /** The channels L1 offers, under the given environment; the number is released after. */
    const offered = async (
      member: { id: string; email: string },
      options: { appEnv: string; simSwap?: SimSwapSignal },
    ) => {
      app = appWith({ email: emailSender, phone: phoneSender }, {}, moduleLogger, options);
      try {
        const pending = (await (
          await login(member.email, `device-${run}-${member.id}`)
        ).json()) as {
          pending_token: string;
          channels: string[];
        };
        trackPending(pending.pending_token);
        const sms = await post('/auth/device/start', {
          pending_token: pending.pending_token,
          channel: 'sms',
        });
        return { channels: pending.channels, sms };
      } finally {
        app = appWith({ email: emailSender, phone: phoneSender });
        await admin.db.execute(sql`
          UPDATE phone_numbers SET released_at = now() WHERE user_id = ${member.id}::uuid`);
        // One code a minute per number (rule 6): the next test sends to the same number.
        await redis.del(otpCooldownKey(destinationHash('sms', PHONE)));
      }
    };

    test('production with a verified e-mail: the code goes by e-mail alone', async () => {
      const { channels, sms } = await offered(await phoneMember(true), { appEnv: 'production' });
      expect(channels).toEqual(['email']);
      expect(sms.status).not.toBe(202);
      expect(((await sms.json()) as { reason: string }).reason).toBe('channel_unavailable');
    });

    test('production with the e-mail not verified: the phone channels stay', async () => {
      const { channels } = await offered(await phoneMember(false), { appEnv: 'production' });
      expect(channels).toEqual(['email', 'sms', 'whatsapp', 'voice']);
    });

    test('other environments, and production with a vendor, are unchanged', async () => {
      const vendor: SimSwapSignal = {
        vendor: 'test-vendor',
        recentSwap: () => Promise.resolve(false),
      };
      for (const options of [
        { appEnv: 'staging' },
        { appEnv: 'local' },
        { appEnv: 'production', simSwap: vendor },
      ]) {
        const { channels, sms } = await offered(await phoneMember(true), options);
        expect([options.appEnv, channels, sms.status]).toEqual([
          options.appEnv,
          ['email', 'sms', 'whatsapp', 'voice'],
          202,
        ]);
      }
    });
  });

  test('a verified phone adds the phone channels, and the code goes to the number', async () => {
    const { id, email } = await newMember();
    await admin.db.execute(sql`
      INSERT INTO phone_numbers (user_id, e164, country, number_type, verified_at, verified_channel)
      VALUES (${id}::uuid, ${PHONE}, 'GB', 'mobile', now(), 'sms')`);
    redisKeys
      .add(otpCooldownKey(destinationHash('sms', PHONE)))
      .add(`rl:otp.send:${sha(PHONE)}`)
      .add(`lock:otp.verify.sms:${sha(PHONE)}`)
      .add(`rl:otp.verify.sms:${sha(PHONE)}`);
    const pending = (await (await login(email, `device-${run}-d`)).json()) as {
      pending_token: string;
      channels: string[];
    };
    trackPending(pending.pending_token);
    expect(pending.channels).toEqual(['email', 'sms', 'whatsapp', 'voice']);
    const started = await post('/auth/device/start', {
      pending_token: pending.pending_token,
      channel: 'whatsapp',
    });
    expect(started.status).toBe(202);
    expect(sent.at(-1)).toMatchObject({ to: PHONE, channel: 'whatsapp' });
    const verified = await post('/auth/device/verify', {
      pending_token: pending.pending_token,
      code: lastCode(),
    });
    expect(verified.status).toBe(200);
  });

  test("N18 names the device's model and city when they are known", async () => {
    const { id, email } = await newMember();
    const device = `device-${run}-n18`;
    // Its own test address: one more sign-in from the run's address would pass `login.ip`'s
    // budget for the tests after it.
    const ip = await freshIp();
    const from = { 'cf-connecting-ip': ip };
    const first = (await (
      await post('/auth/password/login', { email, password: PASSWORD, device_id: device }, from)
    ).json()) as { pending_token: string };
    trackPending(first.pending_token);
    await admin.db.execute(sql`
      UPDATE devices SET model = 'Tecno Spark 10', last_city = 'Abuja'
       WHERE user_id = ${id}::uuid AND fingerprint_hash = ${Buffer.from(sha(device), 'hex')}`);
    expect((await post('/auth/device/start', { ...first, channel: 'email' }, from)).status).toBe(
      202,
    );
    const verified = await post(
      '/auth/device/verify',
      { pending_token: first.pending_token, code: lastCode() },
      from,
    );
    expect(verified.status).toBe(200);
    const n18 = await admin.db.execute<{ params: Record<string, unknown> }>(sql`
      SELECT params FROM notifications
       WHERE user_id = ${id}::uuid AND template_code = 'N18'`);
    expect(n18.length).toBeGreaterThan(0);
    for (const row of n18) {
      expect(row.params).toMatchObject({ device: 'Tecno Spark 10', city: 'Abuja' });
    }
    // TRX-197: L3's answer names the confirmed device for L4, as stored (no N18 fallbacks).
    expect(((await verified.json()) as { device: unknown }).device).toEqual({
      name: 'Tecno Spark 10',
      city: 'Abuja',
    });
    // A known device's sign-in is not a confirmation: its answer carries no device.
    const again = await post(
      '/auth/password/login',
      { email, password: PASSWORD, device_id: device },
      from,
    );
    expect(again.status).toBe(200);
    const known = (await again.json()) as Record<string, unknown>;
    expect(known).toMatchObject({ status: 'signed_in', new_device: false });
    expect(known).not.toHaveProperty('device');
  });

  test("TRX-182: the client's model and the edge's city reach the device and N18, cleaned", async () => {
    // A deployment that trusts the edge's city (TRUST_EDGE_CITY_HEADER=true).
    const saved = app;
    app = appWith({ email: emailSender, phone: phoneSender }, {}, moduleLogger, {
      trustEdgeCity: true,
    });
    try {
      const { id, email } = await newMember();
      const ip = await freshIp();
      // Cloudflare's header carries UTF-8 bytes, which reach the runtime one character per byte.
      const from = {
        'cf-connecting-ip': ip,
        'cf-ipcity': Buffer.from('São Paulo', 'utf8').toString('latin1'),
      };
      const deviceId = `device-${run}-details`;

      // Longer than the contract allows: refused, nothing stored.
      const long = await post(
        '/auth/password/login',
        { email, password: PASSWORD, device_id: deviceId, device: { model: 'x'.repeat(101) } },
        from,
      );
      expect(long.status).toBe(422);

      // A bidirectional override, braces, a tag and a line break are cleaned away, never passed on.
      const first = (await (
        await post(
          '/auth/password/login',
          {
            email,
            password: PASSWORD,
            device_id: deviceId,
            device: { model: ' Tecno\u202e Spark {city} <b>10</b>\n', os_version: 'Android 13' },
          },
          from,
        )
      ).json()) as { pending_token: string };
      trackPending(first.pending_token);
      expect((await post('/auth/device/start', { ...first, channel: 'email' }, from)).status).toBe(
        202,
      );
      const verified = await post(
        '/auth/device/verify',
        { pending_token: first.pending_token, code: lastCode() },
        from,
      );
      expect(verified.status).toBe(200);

      const [stored] = await admin.db.execute<{ model: string; os: string; city: string }>(sql`
      SELECT model, os_version AS os, last_city AS city FROM devices
       WHERE user_id = ${id}::uuid AND fingerprint_hash = ${Buffer.from(sha(deviceId), 'hex')}`);
      const model = 'Tecno Spark city b 10 /b';
      expect(stored).toEqual({ model, os: 'Android 13', city: 'São Paulo' });
      const [n18] = await admin.db.execute<{ params: Record<string, unknown> }>(sql`
      SELECT params FROM notifications
       WHERE user_id = ${id}::uuid AND template_code = 'N18' LIMIT 1`);
      expect(n18!.params).toMatchObject({ device: model, city: 'São Paulo' });
    } finally {
      app = saved;
    }
  });

  test("TRX-182: while the edge's city is not trusted, a client's own cf-ipcity is ignored", async () => {
    // The default (TRUST_EDGE_CITY_HEADER=false): an intruder must not choose the city N18 names.
    const { id, email } = await newMember();
    const ip = await freshIp();
    const from = { 'cf-connecting-ip': ip, 'cf-ipcity': 'Lagos' };
    const deviceId = `device-${run}-spoof`;
    const first = (await (
      await post('/auth/password/login', { email, password: PASSWORD, device_id: deviceId }, from)
    ).json()) as { pending_token: string };
    trackPending(first.pending_token);
    expect((await post('/auth/device/start', { ...first, channel: 'email' }, from)).status).toBe(
      202,
    );
    const verified = await post(
      '/auth/device/verify',
      { pending_token: first.pending_token, code: lastCode() },
      from,
    );
    expect(verified.status).toBe(200);
    const [stored] = await admin.db.execute<{ city: string | null }>(sql`
      SELECT last_city AS city FROM devices
       WHERE user_id = ${id}::uuid AND fingerprint_hash = ${Buffer.from(sha(deviceId), 'hex')}`);
    expect(stored).toEqual({ city: null });
    const [n18] = await admin.db.execute<{ params: Record<string, unknown> }>(sql`
      SELECT params FROM notifications
       WHERE user_id = ${id}::uuid AND template_code = 'N18' LIMIT 1`);
    expect(n18!.params).toMatchObject({ city: 'an unknown place' });
  });

  test("N18's fallbacks are in the member's locale, else in en", async () => {
    // A test address of its own, for the same reason as the test above.
    const ip = await freshIp();
    const from = { 'cf-connecting-ip': ip };
    /** L1 to L3 on a new device for a member in `locale`; the N18 params it queued. */
    const n18For = async (locale: string) => {
      const { id, email } = await newMember();
      await admin.db.execute(sql`UPDATE users SET locale = ${locale} WHERE id = ${id}::uuid`);
      await redis.del(otpCooldownKey(destinationHash('email', email)));
      const device = `device-${run}-n18-${locale}`;
      const first = (await (
        await post('/auth/password/login', { email, password: PASSWORD, device_id: device }, from)
      ).json()) as { pending_token: string };
      trackPending(first.pending_token);
      expect((await post('/auth/device/start', { ...first, channel: 'email' }, from)).status).toBe(
        202,
      );
      const verified = await post(
        '/auth/device/verify',
        { pending_token: first.pending_token, code: lastCode() },
        from,
      );
      expect(verified.status).toBe(200);
      const [row] = await admin.db.execute<{ params: Record<string, unknown> }>(sql`
        SELECT params FROM notifications
         WHERE user_id = ${id}::uuid AND template_code = 'N18' LIMIT 1`);
      return row!.params;
    };
    // fr rows of this run only (no fr copy is seeded yet), removed after the check.
    const frDevice = `Un iPhone ${run}`;
    const frCity = `un lieu inconnu ${run}`;
    await admin.db.execute(sql`
      INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
        ('n18.device.unknown.ios', 'fr', ${frDevice}, 'published', false, 'sign-in test row'),
        ('n18.city.unknown', 'fr', ${frCity}, 'published', false, 'sign-in test row')`);
    try {
      expect(await n18For('fr')).toMatchObject({ device: frDevice, city: frCity });
      // pcm has no row of its own: en, not null and not another locale's.
      expect(await n18For('pcm')).toMatchObject({
        device: 'An iPhone',
        city: 'an unknown place',
      });
    } finally {
      await admin.db.execute(sql`
        DELETE FROM i18n_strings
         WHERE locale = 'fr' AND key IN ('n18.device.unknown.ios', 'n18.city.unknown')
           AND value IN (${frDevice}, ${frCity})`);
    }
  });

  test('a failed integrity verdict is 403 and recorded; a missing platform is 422', async () => {
    const { id, email } = await newMember();
    const failed = await login(email, `device-${run}-e`, { integrity_token: 'local:failed' });
    expect(failed.status).toBe(403);
    expect(await attempts(id)).toEqual([
      { success: false, failure: 'integrity_failed', method: 'password' },
    ]);
    const noPlatform = await app.request('/v1/auth/password/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': IP },
      body: JSON.stringify({ email, password: PASSWORD, device_id: `device-${run}-e` }),
    });
    expect(noPlatform.status).toBe(422);
  });

  test('a suspended member signs in and is told the status (rule 26)', async () => {
    const { email } = await newMember('suspended');
    const body = await signInNewDevice(email, `device-${run}-f`);
    expect(body).toMatchObject({ status: 'signed_in', account_status: 'suspended' });

    // GAP-MOD03-62: PM6 still answers for a suspended member (an unknown challenge is 404, past
    // the guard). Re-auth takes them too, for the data export (GAP-MOD03-113, P-0727).
    const auth = { authorization: `Bearer ${body.access_token}` };
    const pm6 = await post(
      `/me/security/sign-ins/${crypto.randomUUID()}/answer`,
      { answer: 'not_me' },
      auth,
    );
    expect(pm6.status).toBe(404);
    expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(204);
  });

  test('GAP-MOD03-113: a suspended or banned member re-authenticates for the data export, and only that opens', async () => {
    const put = (path: string, body: unknown, auth: Record<string, string>) =>
      app.request(`/v1${path}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': IP, ...auth },
        body: JSON.stringify(body),
      });
    // Its own test address: five more sign-ins from the run's address would pass `login.ip`'s
    // budget for the tests after it.
    const ip = await freshIp();
    const from = { 'cf-connecting-ip': ip };
    for (const status of ['suspended', 'banned'] as const) {
      for (const proof of ['password', 'email_code'] as const) {
        const { id, email } = await newMember();
        const { access_token: token, sessionId } = await signInNewDevice(
          email,
          `device-${run}-x-${status}-${proof}`,
          from,
        );
        await admin.db.execute(
          sql`UPDATE users SET status = ${status}::account_status_t WHERE id = ${id}::uuid`,
        );
        redisKeys.add(`rl:export.user:${id}`);
        const auth = { authorization: `Bearer ${token}` };
        const exportNow = () =>
          post('/me/export', undefined, { ...auth, 'idempotency-key': crypto.randomUUID() });
        // Outside the window the export is refused for re-auth, not for the status (TRX-005).
        const before = await exportNow();
        expect([status, proof, before.status]).toEqual([status, proof, 403]);
        expect(((await before.json()) as { reason: string }).reason).toBe('reauth_required');
        if (proof === 'password') {
          expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(204);
        } else {
          // The sign-in just sent a code to this address: one a minute (rule 6).
          await redis.del(otpCooldownKey(destinationHash('email', email)));
          expect((await post('/auth/reauth/start', undefined, auth)).status).toBe(202);
          expect(sent.at(-1)).toMatchObject({ to: email, purpose: 'reauth' });
          expect((await post('/auth/reauth', { code: lastCode() }, auth)).status).toBe(204);
        }
        expect(await redis.get(reauthKey(sessionId))).toBe(proof);
        expect([status, proof, (await exportNow()).status]).toEqual([status, proof, 202]);
        // The other M+ route that admits them, deletion, is refused by the database inside the
        // window: they ask through a privacy request instead (P-0734), and nothing is scheduled.
        const deletion = await post(
          '/me/deletion',
          { reasons: ['met', 'cost'], story_opt_in: false },
          { ...auth, 'idempotency-key': crypto.randomUUID() },
        );
        expect([status, proof, deletion.status]).toEqual([status, proof, 409]);
        expect(((await deletion.json()) as { reason: string }).reason).toBe('deletion_state');
        const [scheduled] = await admin.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM account_deletions WHERE user_id = ${id}::uuid`);
        expect(scheduled!.n).toBe(0);
        // The window opens nothing else: an M+ route that keeps the default still refuses.
        const password = await put(
          '/me/password',
          {
            current_password: PASSWORD,
            new_password: `${PASSWORD} changed`,
            sign_out_others: false,
          },
          auth,
        );
        expect([status, proof, password.status]).toEqual([status, proof, 403]);
        // Both statuses answer `suspended` (memberStatusRefusal, rule 26: H6).
        expect(((await password.json()) as { reason: string }).reason).toBe('suspended');
      }
    }
    // A deleted account is still refused: its session ends (401), and no window opens.
    const { id, email } = await newMember();
    const { access_token: token, sessionId } = await signInNewDevice(
      email,
      `device-${run}-x-del`,
      from,
    );
    await admin.db.execute(
      sql`UPDATE users SET status = 'deleted'::account_status_t WHERE id = ${id}::uuid`,
    );
    const auth = { authorization: `Bearer ${token}` };
    expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(401);
    expect((await post('/auth/reauth/start', undefined, auth)).status).toBe(401);
    expect(await redis.exists(reauthKey(sessionId))).toBe(false);
  });

  test('P-1159: a sign-in and a later refresh record the member as active (migration 0337)', async () => {
    const { id, email } = await newMember();
    const lastActive = async () => {
      const [row] = await admin.db.execute<{ at: string | null }>(
        sql`SELECT last_active_at::text AS at FROM users WHERE id = ${id}::uuid`,
      );
      return row!.at === null ? null : new Date(row!.at);
    };
    expect(await lastActive()).toBeNull();
    // Its own test address, so this sign-in does not spend the run's `login.ip` budget.
    const ip = await freshIp();
    const body = (await signInNewDevice(email, `device-${run}-active`, {
      'cf-connecting-ip': ip,
    })) as unknown as {
      refresh_token: string;
    };
    const signedIn = await lastActive();
    expect(signedIn).not.toBeNull();
    expect(Date.now() - signedIn!.getTime()).toBeLessThan(60_000);

    // A day later the app refreshes its access token: the member is active again.
    await admin.db.execute(
      sql`UPDATE users SET last_active_at = now() - interval '1 day' WHERE id = ${id}::uuid`,
    );
    const sessions = createSessionTokens({ database, redis, access });
    const rotated = await sessions.refresh(body.refresh_token);
    expect(rotated).toHaveProperty('accessToken');
    const refreshed = await lastActive();
    expect(Date.now() - refreshed!.getTime()).toBeLessThan(60_000);
  });

  test('rule 27, API gate: a log scan at debug level finds no password, code or token', async () => {
    // Every line the logger writes, at its most verbose, while passwords, codes and tokens pass
    // through sign-in, the new-device code, re-auth (with its error path), refresh and reuse.
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    const out = spyOn(console, 'log').mockImplementation(capture);
    const err = spyOn(console, 'error').mockImplementation(capture);
    const debug = createLogger('debug');
    const secrets = new Set<string>([PASSWORD]);
    const firstCode = sent.length;
    try {
      app = appWith({ email: emailSender, phone: phoneSender }, {}, debug);
      const { email } = await newMember();
      const wrong = 'a wrong synthetic passphrase';
      secrets.add(wrong);
      const refused = await post('/auth/password/login', {
        email,
        password: wrong,
        device_id: `device-${run}-scan`,
      });
      expect(refused.status).toBe(401);
      const body = (await signInNewDevice(email, `device-${run}-scan`)) as unknown as {
        access_token: string;
        refresh_token: string;
      };
      secrets.add(body.access_token).add(body.refresh_token);
      const auth = { authorization: `Bearer ${body.access_token}` };
      expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(204);
      expect((await post('/auth/reauth', { password: wrong }, auth)).status).toBe(401);
      // The error path logs too: the re-auth window cannot be written.
      app = appWith(
        { email: emailSender, phone: phoneSender },
        { openReauthWindow: () => Promise.reject(new Error('redis down')) },
        debug,
      );
      expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(503);
      const sessions = createSessionTokens({ database, redis, access, logger: debug });
      const rotated = await sessions.refresh(body.refresh_token);
      if ('accessToken' in rotated) secrets.add(rotated.accessToken).add(rotated.refreshToken);
      expect((await sessions.refresh(body.refresh_token)) as unknown).toEqual({
        refused: 'token_reuse',
        sessionId: expect.any(String),
      });
    } finally {
      out.mockRestore();
      err.mockRestore();
      app = appWith({ email: emailSender, phone: phoneSender });
    }
    const codes = sent.slice(firstCode).map((s) => s.code);
    expect(codes.length).toBeGreaterThan(0);
    expect(lines.length).toBeGreaterThan(5);
    const leaks = [
      ...[...secrets].filter((secret) => lines.some((line) => line.includes(secret))),
      ...codes.filter((code) =>
        lines.some((line) => new RegExp(`(?<!\\d)${code}(?!\\d)`).test(line)),
      ),
    ];
    expect(leaks).toEqual([]);
  });

  test('rule 26: banned and deletion_pending members sign in and are told the status', async () => {
    const banned = await newMember('banned');
    expect(await signInNewDevice(banned.email, `device-${run}-ban`)).toMatchObject({
      status: 'signed_in',
      account_status: 'banned',
    });
    const leaving = await newMember();
    await admin.db.execute(sql`
      UPDATE users SET status = 'deletion_pending'::account_status_t,
                       deletion_scheduled_for = now() + interval '14 days'
       WHERE id = ${leaving.id}::uuid`);
    expect(await signInNewDevice(leaving.email, `device-${run}-del`)).toMatchObject({
      status: 'signed_in',
      account_status: 'deletion_pending',
    });
  });

  test('PM6 refuses a session whose account is back in onboarding: 409 (GAP-MOD03-62)', async () => {
    const { id, email } = await newMember();
    const body = await signInNewDevice(email, `device-${run}-o`);
    expect(body).toMatchObject({ status: 'signed_in' });
    // The guard reads the status on every call, so the change takes effect at once.
    await admin.db.execute(
      sql`UPDATE users SET status = 'onboarding'::account_status_t WHERE id = ${id}::uuid`,
    );
    const pm6 = await post(
      `/me/security/sign-ins/${crypto.randomUUID()}/answer`,
      { answer: 'not_me' },
      { authorization: `Bearer ${body.access_token}` },
    );
    expect(pm6.status).toBe(409);
    expect(((await pm6.json()) as { reason: string }).reason).toBe('onboarding_incomplete');
  });

  // Push tokens on a session's device (GAP-MOD03-87; MOD-11 TRX-175). Synthetic; they go with
  // their fixture users.
  let pushN = 0;
  const pushTokenOn = async (sessionId: string) => {
    pushN += 1;
    await admin.db.execute(sql`
      INSERT INTO push_tokens (user_id, device_id, token, platform)
      SELECT user_id, device_id, ${`ExponentPushToken[si${run.replaceAll('-', '')}x${pushN}]`}, 'ios'
        FROM sessions WHERE id = ${sessionId}::uuid AND device_id IS NOT NULL`);
  };
  const pushTokensOn = async (sessionId: string) => {
    const [row] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM push_tokens t JOIN sessions s ON s.device_id = t.device_id
       WHERE s.id = ${sessionId}::uuid`);
    return row!.n;
  };

  describe('PUT /v1/me/password (MOD-03-API-08, GAP-MOD03-76)', () => {
    const NEW_PASSWORD = 'a new synthetic passphrase';
    const put = (token: string, body: unknown, target = app) =>
      target.request('/v1/me/password', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const change = (signOutOthers: boolean, current = PASSWORD, next = NEW_PASSWORD) => ({
      current_password: current,
      new_password: next,
      sign_out_others: signOutOthers,
    });
    const credential = async (memberId: string) => {
      const [row] = await database.db.execute<{ hash: string; must_change: boolean }>(sql`
        SELECT password_hash AS hash, must_change FROM password_credentials
         WHERE user_id = ${memberId}::uuid`);
      return row!;
    };
    const session = async (sessionId: string) => {
      const [row] = await admin.db.execute<{ revoked: boolean; reason: string | null }>(sql`
        SELECT revoked_at IS NOT NULL AS revoked, revoke_reason::text AS reason
          FROM sessions WHERE id = ${sessionId}::uuid`);
      return row!;
    };
    const n19 = async (memberId: string) =>
      (
        await admin.db.execute<{ id: string }>(sql`
          SELECT id::text AS id FROM notifications
           WHERE user_id = ${memberId}::uuid AND template_code = 'N19'`)
      ).length;

    test('M+, the current password as at re-auth, the E5 policy on new_password', async () => {
      const { id, email } = await newMember();
      const { access_token: token, sessionId } = await signInNewDevice(email, `device-${run}-p1`);
      const auth = { authorization: `Bearer ${token}` };
      // Outside the re-auth window: 403, nothing checked.
      const outside = await put(token, change(true));
      expect(outside.status).toBe(403);
      expect(((await outside.json()) as { reason: string }).reason).toBe('reauth_required');

      expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(204);
      const before = await credential(id);
      // A wrong current password is 401 and counts toward the pause, as at re-auth.
      const counter = `rl:login.account:${accountSubject(email)}`;
      expect(await redis.exists(counter)).toBe(false);
      expect((await put(token, change(true, 'wrong'))).status).toBe(401);
      expect(await redis.exists(counter)).toBe(true);
      // The new password meets the E5 rule; the refusal names new_password.
      const short = await put(token, change(true, PASSWORD, 'short'));
      expect(short.status).toBe(422);
      expect(
        ((await short.json()) as { errors: { path: string; code: string }[] }).errors,
      ).toMatchObject([{ path: 'new_password', code: 'too_short' }]);
      // sign_out_others has no default.
      expect(
        (await put(token, { current_password: PASSWORD, new_password: NEW_PASSWORD })).status,
      ).toBe(422);
      expect((await credential(id)).hash).toBe(before.hash);
      expect(await n19(id)).toBe(0);
      expect((await session(sessionId)).revoked).toBe(false);
    });

    test('a change ends the other sessions as password_changed and queues N19', async () => {
      const { id, email } = await newMember();
      const other = await signInNewDevice(email, `device-${run}-p2`);
      const me = await signInNewDevice(email, `device-${run}-p3`);
      await pushTokenOn(other.sessionId);
      await pushTokenOn(me.sessionId);
      const auth = { authorization: `Bearer ${me.access_token}` };
      expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(204);
      expect((await put(me.access_token, change(true))).status).toBe(204);
      expect(await session(other.sessionId)).toEqual({ revoked: true, reason: 'password_changed' });
      // The ended device's push tokens go with it; this device keeps its own (GAP-MOD03-87).
      expect([await pushTokensOn(other.sessionId), await pushTokensOn(me.sessionId)]).toEqual([
        0, 1,
      ]);
      expect(await redis.exists(sessionDenyKey(other.sessionId))).toBe(true);
      expect((await session(me.sessionId)).revoked).toBe(false);
      expect(await n19(id)).toBe(1);
      // The new password signs in; the old one no longer does.
      expect(
        (
          await post('/auth/password/login', {
            email,
            password: PASSWORD,
            device_id: `device-${run}-p3`,
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await post('/auth/password/login', {
            email,
            password: NEW_PASSWORD,
            device_id: `device-${run}-p3`,
          })
        ).status,
      ).toBe(200);
    });

    // GAP-MOD03-76 as amended (coordinator, 10 Dec 2026): a password that must be reset (PM6 "not
    // me", GAP-MOD03-48) changes only through reset (R1). 409 comes before the password is read, so
    // even the right one is refused and nothing counts toward L1.
    test('must_change: 409 password_reset_required, nothing counted, nothing changed', async () => {
      const { id, email } = await newMember();
      const me = await signInNewDevice(email, `device-${run}-p6`);
      const auth = { authorization: `Bearer ${me.access_token}` };
      expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(204);
      await admin.db.execute(sql`
        UPDATE password_credentials SET must_change = true WHERE user_id = ${id}::uuid`);
      const before = await credential(id);
      const counter = `rl:login.account:${accountSubject(email)}`;
      const counted = await redis.get(counter);
      for (const current of [PASSWORD, 'not-the-password']) {
        const res = await put(me.access_token, change(false, current));
        expect(res.status).toBe(409);
        expect(((await res.json()) as { reason: string }).reason).toBe('password_reset_required');
      }
      expect(await redis.get(counter)).toBe(counted);
      expect(await credential(id)).toEqual(before);
      expect(await n19(id)).toBe(0);
    });

    test('without sign_out_others the other sessions stay; P-1395: with it, a deny-list failure after the commit still ends them', async () => {
      const { id, email } = await newMember();
      const other = await signInNewDevice(email, `device-${run}-p4`);
      const me = await signInNewDevice(email, `device-${run}-p5`);
      const auth = { authorization: `Bearer ${me.access_token}` };
      expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(204);

      const before = await credential(id);
      await pushTokenOn(other.sessionId);
      expect((await put(me.access_token, change(false))).status).toBe(204);
      expect((await session(other.sessionId)).revoked).toBe(false);
      // Keeping the other sessions keeps their devices' push tokens.
      expect(await pushTokensOn(other.sessionId)).toBe(1);
      expect((await credential(id)).hash).not.toBe(before.hash);
      expect(await n19(id)).toBe(1);

      // P-1395: the deny list fails after the commit; the other session is ended all the same.
      const changed = await credential(id);
      let denies = 0;
      const failing = appWith(
        { email: emailSender, phone: phoneSender },
        { deny: () => ((denies += 1), Promise.reject(new Error('redis down'))) },
      );
      expect(
        (await put(me.access_token, change(true, NEW_PASSWORD, PASSWORD), failing)).status,
      ).toBe(204);
      // Tried after the commit, with its retries; never on the list.
      expect(denies).toBe(3);
      expect(await redis.exists(sessionDenyKey(other.sessionId))).toBe(false);
      expect((await credential(id)).hash).not.toBe(changed.hash);
      expect((await session(other.sessionId)).revoked).toBe(true);
      expect(await pushTokensOn(other.sessionId)).toBe(0);
      expect(await n19(id)).toBe(2);
      // The other device's access token is refused by the database revoke.
      const refused = await post(
        '/auth/reauth',
        { password: PASSWORD },
        { authorization: `Bearer ${other.access_token}` },
      );
      expect(refused.status).toBe(401);
      expect(((await refused.json()) as { reason: string }).reason).toBe('session_expired');
    });
  });

  test('re-auth by password and by e-mail code opens the window; a wrong password is 401', async () => {
    const { email } = await newMember();
    const { access_token: token, sessionId } = await signInNewDevice(email, `device-${run}-g`);
    const auth = { authorization: `Bearer ${token}` };
    expect((await post('/auth/reauth', { password: 'wrong' }, auth)).status).toBe(401);
    expect(await redis.exists(reauthKey(sessionId))).toBe(false);
    expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(204);
    expect(await redis.exists(reauthKey(sessionId))).toBe(true);
    // The window's value is the method (MOD-16-API-04, ruling Q2): deletion records it.
    expect(await redis.get(reauthKey(sessionId))).toBe('password');
    await redis.del(reauthKey(sessionId));

    // The new-device code's cool-down must pass before another code goes to the address.
    await redis.del(otpCooldownKey(destinationHash('email', email)));
    expect((await post('/auth/reauth/start', undefined, auth)).status).toBe(202);
    expect(sent.at(-1)).toMatchObject({ to: email, purpose: 'reauth' });
    expect((await post('/auth/reauth', { code: otherCode(lastCode()) }, auth)).status).toBe(422);
    expect((await post('/auth/reauth', { code: lastCode() }, auth)).status).toBe(204);
    expect(await redis.exists(reauthKey(sessionId))).toBe(true);
    expect(await redis.get(reauthKey(sessionId))).toBe('email_code');
    expect((await post('/auth/reauth', { password: PASSWORD })).status).toBe(401);
  });

  test('re-auth by password counts toward the lock, and a locked account cannot re-auth', async () => {
    const { email } = await newMember();
    const { access_token: token, sessionId } = await signInNewDevice(email, `device-${run}-lk`);
    const auth = { authorization: `Bearer ${token}` };
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      statuses.push((await post('/auth/reauth', { password: `wrong ${i}` }, auth)).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 423]);
    // The right password is refused while the lock runs, and no window opens.
    expect((await post('/auth/reauth', { password: PASSWORD }, auth)).status).toBe(423);
    expect(await redis.exists(reauthKey(sessionId))).toBe(false);
  }, 30_000);

  test('a device whose trust was revoked needs the code again', async () => {
    const { id, email } = await newMember();
    const device = `device-${run}-rv`;
    await signInNewDevice(email, device);
    const trusted = (await (await login(email, device)).json()) as Record<string, unknown>;
    expect(trusted.access_token).toBeString();
    await admin.db.execute(sql`
      UPDATE devices SET revoked_at = now()
       WHERE user_id = ${id}::uuid AND fingerprint_hash = ${Buffer.from(sha(device), 'hex')}`);
    const again = await login(email, device);
    expect(again.status).toBe(200);
    const body = (await again.json()) as Record<string, unknown>;
    expect(body.access_token).toBeUndefined();
    expect(body.pending_token).toBeString();
    trackPending(body.pending_token as string);
  });

  test("PM6: another member's real challenge answers 404, as an unknown id, and stays pending; its own member answers it (P-1020)", async () => {
    // Its own test address, so these three sign-ins leave `login.ip`'s budget to the tests after it.
    const ip = await freshIp();
    const from = { 'cf-connecting-ip': ip };
    const owner = await newMember();
    const ownerFirst = await signInNewDevice(owner.email, `device-${run}-p1020a`, from);
    await signInNewDevice(owner.email, `device-${run}-p1020b`, from);
    const [challenge] = await admin.db.execute<{ id: string }>(sql`
      SELECT c.id::text AS id FROM new_device_challenges c JOIN devices d ON d.id = c.device_id
       WHERE c.user_id = ${owner.id}::uuid
         AND d.fingerprint_hash = ${Buffer.from(sha(`device-${run}-p1020b`), 'hex')}`);
    const other = await newMember();
    const otherSession = await signInNewDevice(other.email, `device-${run}-p1020c`, from);
    const asOther = { authorization: `Bearer ${otherSession.access_token}` };
    const theirs = await post(
      `/me/security/sign-ins/${challenge!.id}/answer`,
      { answer: 'not_me' },
      asOther,
    );
    const unknown = await post(
      `/me/security/sign-ins/${crypto.randomUUID()}/answer`,
      { answer: 'not_me' },
      asOther,
    );
    expect([theirs.status, unknown.status]).toEqual([404, 404]);
    const [still] = await admin.db.execute<{ answer: string }>(sql`
      SELECT answer::text AS answer FROM new_device_challenges WHERE id = ${challenge!.id}::uuid`);
    expect(still!.answer).toBe('pending');
    // The positive control: the challenge's own member answers it.
    const own = await post(
      `/me/security/sign-ins/${challenge!.id}/answer`,
      { answer: 'was_me' },
      { authorization: `Bearer ${ownerFirst.access_token}` },
    );
    expect(own.status).toBe(204);
  });

  // P-1332 (TRX-1106): an address that is not one is stored as null, and the request goes on.
  test('P-1332: a malformed caller address signs in; the device, attempts, session, code and not_me reset keep no address', async () => {
    // Five parts: it passes the old character filter, but it is not an address.
    const bad = await cleared(`${nextIp()}.7`);
    const from = { 'cf-connecting-ip': bad };
    const { id, email } = await newMember();
    const first = await signInNewDevice(email, `device-${run}-p1332a`, from);
    await signInNewDevice(email, `device-${run}-p1332b`, from);
    const [challenge] = await admin.db.execute<{ id: string }>(sql`
      SELECT c.id::text AS id FROM new_device_challenges c JOIN devices d ON d.id = c.device_id
       WHERE c.user_id = ${id}::uuid
         AND d.fingerprint_hash = ${Buffer.from(sha(`device-${run}-p1332b`), 'hex')}`);
    const answered = await post(
      `/me/security/sign-ins/${challenge!.id}/answer`,
      { answer: 'not_me' },
      { ...from, authorization: `Bearer ${first.access_token}` },
    );
    expect(answered.status).toBe(204);
    const [rows] = await admin.db.execute<Record<string, number>>(sql`
      SELECT (SELECT count(*)::int FROM devices WHERE user_id = ${id}::uuid) AS devices,
             (SELECT count(last_ip)::int FROM devices WHERE user_id = ${id}::uuid) AS device_ips,
             (SELECT count(*)::int FROM login_attempts WHERE user_id = ${id}::uuid) AS attempts,
             (SELECT count(ip)::int FROM login_attempts WHERE user_id = ${id}::uuid) AS attempt_ips,
             (SELECT count(*)::int FROM sessions WHERE user_id = ${id}::uuid) AS sessions,
             (SELECT count(ip)::int FROM sessions WHERE user_id = ${id}::uuid) AS session_ips,
             (SELECT count(*)::int FROM otp_challenges WHERE user_id = ${id}::uuid) AS codes,
             (SELECT count(ip)::int FROM otp_challenges WHERE user_id = ${id}::uuid) AS code_ips,
             (SELECT count(*)::int FROM password_resets
               WHERE user_id = ${id}::uuid AND source = 'not_me') AS resets,
             (SELECT count(requested_ip)::int FROM password_resets
               WHERE user_id = ${id}::uuid) AS reset_ips`);
    // Every row was written, and none of them holds an address.
    expect(rows).toMatchObject({ device_ips: 0, attempt_ips: 0, session_ips: 0, code_ips: 0 });
    expect(rows!.reset_ips).toBe(0);
    for (const written of ['devices', 'attempts', 'sessions', 'codes', 'resets'] as const) {
      expect(rows![written]).toBeGreaterThan(0);
    }
  });

  test('PM6 not_me ends every session, retires the password and is answered once', async () => {
    const { id, email } = await newMember();
    const first = await signInNewDevice(email, `device-${run}-h`);
    const second = await signInNewDevice(email, `device-${run}-i`);
    await pushTokenOn(first.sessionId);
    await pushTokenOn(second.sessionId);
    const [challenge] = await admin.db.execute<{ id: string }>(sql`
      SELECT c.id::text AS id FROM new_device_challenges c JOIN devices d ON d.id = c.device_id
       WHERE c.user_id = ${id}::uuid AND d.fingerprint_hash = ${Buffer.from(sha(`device-${run}-i`), 'hex')}`);
    const auth = { authorization: `Bearer ${first.access_token}` };

    const missing = await post(
      `/me/security/sign-ins/${crypto.randomUUID()}/answer`,
      { answer: 'not_me' },
      auth,
    );
    expect(missing.status).toBe(404);

    const answered = await post(
      `/me/security/sign-ins/${challenge!.id}/answer`,
      { answer: 'not_me' },
      auth,
    );
    expect(answered.status).toBe(204);
    const sessions = await admin.db.execute<{ reason: string | null }>(sql`
      SELECT revoke_reason AS reason FROM sessions WHERE user_id = ${id}::uuid`);
    expect(sessions.map((s) => s.reason)).toEqual(['not_me', 'not_me']);
    // Every ended device's push tokens go: the member says a device is not theirs (GAP-MOD03-87).
    expect([await pushTokensOn(first.sessionId), await pushTokensOn(second.sessionId)]).toEqual([
      0, 0,
    ]);
    expect(await redis.exists(sessionDenyKey(first.sessionId))).toBe(true);
    expect(await redis.exists(sessionDenyKey(second.sessionId))).toBe(true);
    const [reset] = await admin.db.execute<{ source: string; must: boolean }>(sql`
      SELECT r.source, p.must_change AS must FROM password_resets r
        JOIN password_credentials p ON p.user_id = r.user_id WHERE r.user_id = ${id}::uuid`);
    expect(reset).toEqual({ source: 'not_me', must: true });
    const [device] = await admin.db.execute<{ revoked: boolean; trusted: boolean }>(sql`
      SELECT revoked_at IS NOT NULL AS revoked, trusted_at IS NOT NULL AS trusted FROM devices
       WHERE user_id = ${id}::uuid AND fingerprint_hash = ${Buffer.from(sha(`device-${run}-i`), 'hex')}`);
    expect(device).toEqual({ revoked: true, trusted: false });

    // The old password no longer signs in, and says nothing more than a wrong one (GAP-MOD03-48).
    const retired = await login(email, `device-${run}-h`);
    expect(retired.status).toBe(401);
    expect(((await retired.json()) as { reason: string }).reason).toBe('invalid_credentials');

    // The session that answered is ended too.
    const after = await post(
      `/me/security/sign-ins/${challenge!.id}/answer`,
      { answer: 'was_me' },
      auth,
    );
    expect(after.status).toBe(401);
  });

  test('L3 refuses a code from another pending sign-in of the same member', async () => {
    const { id, email } = await newMember();
    const begin = async (device: string) => {
      const body = (await (await login(email, device)).json()) as { pending_token: string };
      trackPending(body.pending_token);
      await redis.del(otpCooldownKey(destinationHash('email', email)));
      expect((await post('/auth/device/start', { ...body, channel: 'email' })).status).toBe(202);
      return body.pending_token;
    };
    const tokenA = await begin(`device-${run}-m`);
    // A's challenge has used its five sends, so B's start makes a new challenge with its own code
    // (a live challenge is otherwise resent, and both pending sign-ins would share one code).
    await admin.db.execute(sql`
      UPDATE otp_challenges SET sends = 5
       WHERE user_id = ${id}::uuid AND purpose = 'new_device'`);
    const tokenB = await begin(`device-${run}-n`);
    const codeB = lastCode();
    const crossed = await post('/auth/device/verify', { pending_token: tokenA, code: codeB });
    expect(crossed.status).toBe(410);
    expect(((await crossed.json()) as { reason: string }).reason).toBe('code_expired');
    // Nothing was confirmed, and token A is still unspent but cannot finish.
    const [confirmed] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM new_device_challenges
       WHERE user_id = ${id}::uuid AND confirmed_at IS NOT NULL`);
    expect(confirmed!.n).toBe(0);
    expect(await redis.exists(pendingSignInKey(tokenA))).toBe(true);
    expect(await redis.exists(pendingSignInKey(tokenB))).toBe(true);
  });

  test('P-1395: PM6 not_me commits when the deny list fails, and the database refuses the ended session', async () => {
    const { id, email } = await newMember();
    const signedIn = await signInNewDevice(email, `device-${run}-o`);
    const broken = appWith(
      { email: emailSender },
      { deny: () => Promise.reject(new Error('redis down')) },
    );
    const [challenge] = await admin.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM new_device_challenges WHERE user_id = ${id}::uuid`);
    const res = await broken.request(`/v1/me/security/sign-ins/${challenge!.id}/answer`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': IP,
        authorization: `Bearer ${signedIn.access_token}`,
      },
      body: JSON.stringify({ answer: 'not_me' }),
    });
    expect(res.status).toBe(204);
    const [state] = await admin.db.execute<{ answer: string; live: number }>(sql`
      SELECT (SELECT answer::text FROM new_device_challenges WHERE id = ${challenge!.id}::uuid) AS answer,
             (SELECT count(*)::int FROM sessions WHERE user_id = ${id}::uuid AND revoked_at IS NULL) AS live`);
    expect(state).toEqual({ answer: 'not_me', live: 0 });
    expect(await redis.exists(sessionDenyKey(signedIn.sessionId))).toBe(false);
    const refused = await post(
      '/auth/reauth',
      { password: PASSWORD },
      { authorization: `Bearer ${signedIn.access_token}` },
    );
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { reason: string }).reason).toBe('session_expired');
  });

  test('re-auth answers 503 when the window cannot be written', async () => {
    const { email } = await newMember();
    const signedIn = await signInNewDevice(email, `device-${run}-p`);
    const broken = appWith(
      { email: emailSender },
      { openReauthWindow: () => Promise.reject(new Error('redis down')) },
    );
    const res = await broken.request('/v1/auth/reauth', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': IP,
        authorization: `Bearer ${signedIn.access_token}`,
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(res.status).toBe(503);
  });

  test('re-auth refuses a reauth code that was not issued to this member', async () => {
    const { email } = await newMember();
    const signedIn = await signInNewDevice(email, `device-${run}-q`);
    // A live reauth challenge for the address with no member on it.
    await admin.db.execute(sql`
      INSERT INTO otp_challenges (purpose, channel, user_id, destination_hash, destination_hint,
                                  code_hash, expires_at, max_attempts)
      VALUES ('reauth', 'email', NULL,
              ${Buffer.from(destinationHash('email', email), 'hex')}, 'm•••@example.test',
              ${await hashPassword('424242')}, now() + interval '5 minutes', 5)`);
    redisKeys.add(`rl:otp.verify.email:${sha(email)}`);
    const res = await post(
      '/auth/reauth',
      { code: '424242' },
      { authorization: `Bearer ${signedIn.access_token}` },
    );
    expect(res.status).toBe(410);
    expect(await redis.exists(reauthKey(signedIn.sessionId))).toBe(false);
    await admin.db.execute(sql`
      DELETE FROM otp_challenges
       WHERE destination_hash = ${Buffer.from(destinationHash('email', email), 'hex')}`);
  });

  test('was_me is recorded once; a second answer is 409', async () => {
    const { id, email } = await newMember();
    const signedIn = await signInNewDevice(email, `device-${run}-j`);
    const [challenge] = await admin.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM new_device_challenges WHERE user_id = ${id}::uuid`);
    const auth = { authorization: `Bearer ${signedIn.access_token}` };
    const path = `/me/security/sign-ins/${challenge!.id}/answer`;
    expect((await post(path, { answer: 'was_me' }, auth)).status).toBe(204);
    const again = await post(path, { answer: 'not_me' }, auth);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { reason: string }).reason).toBe('already_answered');
  });

  test('without code senders the code steps answer 503', async () => {
    const { email } = await newMember();
    const unwired = appWith({});
    const res = await unwired.request('/v1/auth/password/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-platform': 'android',
        'cf-connecting-ip': IP,
      },
      body: JSON.stringify({ email, password: PASSWORD, device_id: `device-${run}-k` }),
    });
    const pending = (await res.json()) as { pending_token: string };
    trackPending(pending.pending_token);
    const start = await unwired.request('/v1/auth/device/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': IP },
      body: JSON.stringify({ pending_token: pending.pending_token, channel: 'email' }),
    });
    expect(start.status).toBe(503);
  });

  // MOD-03-API-09 (rule 28, TRX-145): the web app signs in through L1 to L3 in cookie mode, end to
  // end; the cookie it gets is a working refresh token.
  test('web mode: L1 to L3 set the refresh cookie, answer the access token only, and it refreshes', async () => {
    const WEB: WebSessionOptions = {
      appEnv: 'staging',
      allowedOrigins: ['https://pay.example.test'],
    };
    const webApp = appWith({ email: emailSender, phone: phoneSender }, {}, moduleLogger, {
      web: WEB,
    });
    const web = {
      'content-type': 'application/json',
      'x-client-platform': 'web',
      'cf-connecting-ip': IP,
      'x-client-mode': 'web',
      'x-csrf': '1',
      origin: 'https://pay.example.test',
    };
    const webPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      webApp.request(`/v1${path}`, {
        method: 'POST',
        headers: { ...web, ...headers },
        body: JSON.stringify(body),
      });
    const cookieOf = (res: Response) =>
      /^__Host-mm_refresh=([^;]+);/.exec(res.headers.get('set-cookie') ?? '')?.[1];
    const { email } = await newMember();
    const device = `device-${run}-web`;
    const credentials = { email, password: PASSWORD, device_id: device };

    // Without X-CSRF, or from another origin, the sign-in is refused before the password is read.
    const noCsrf = await webPost('/auth/password/login', credentials, { 'x-csrf': '' });
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as { reason: string }).reason).toBe('csrf_failed');
    const elsewhere = await webPost('/auth/password/login', credentials, {
      origin: 'https://elsewhere.example.test',
    });
    expect(elsewhere.status).toBe(403);

    // L1 on an unseen browser: the code step, and no cookie yet.
    const first = await webPost('/auth/password/login', credentials);
    expect(first.status).toBe(200);
    expect(first.headers.get('set-cookie')).toBeNull();
    const pending = (await first.json()) as { status: string; pending_token: string };
    expect(pending.status).toBe('device_confirmation_required');
    trackPending(pending.pending_token);
    await redis.del(otpCooldownKey(destinationHash('email', email)));
    // L2 sends the code; L3 confirms the browser and sets the cookie.
    const started = await webPost('/auth/device/start', { ...pending, channel: 'email' });
    expect(started.status).toBe(202);
    const verified = await webPost('/auth/device/verify', {
      pending_token: pending.pending_token,
      code: lastCode(),
    });
    expect(verified.status).toBe(200);
    expect(verified.headers.get('cache-control')).toBe('no-store');
    const l3 = (await verified.json()) as Record<string, unknown>;
    expect(l3.status).toBe('signed_in');
    expect(l3.new_device).toBe(true);
    expect(l3).not.toHaveProperty('refresh_token');
    const l3Cookie = cookieOf(verified);
    expect(l3Cookie).toBeString();
    expect(verified.headers.get('set-cookie')).toContain('HttpOnly');
    const l3Session = (await access.verify(l3.access_token as string))!.sessionId;
    redisKeys.add(reauthKey(l3Session)).add(sessionDenyKey(l3Session));

    // L1 again on the now-trusted browser signs straight in, also by cookie.
    const again = await webPost('/auth/password/login', credentials);
    expect(again.status).toBe(200);
    const l1 = (await again.json()) as Record<string, unknown>;
    expect(l1.status).toBe('signed_in');
    expect(l1).not.toHaveProperty('refresh_token');
    const l1Cookie = cookieOf(again);
    expect(l1Cookie).toBeString();
    expect(l1Cookie).not.toBe(l3Cookie);
    const l1Session = (await access.verify(l1.access_token as string))!.sessionId;
    redisKeys.add(reauthKey(l1Session)).add(sessionDenyKey(l1Session));

    // P-0517: both sessions began in web mode, so each is a web session, in its row and its token.
    for (const [token, session] of [
      [l3.access_token, l3Session],
      [l1.access_token, l1Session],
    ] as const) {
      expect(await access.verify(token as string)).toMatchObject({ clientKind: 'web' });
      const [row] = await admin.db.execute<{ kind: string }>(
        sql`SELECT client_kind AS kind FROM sessions WHERE id = ${session}::uuid`,
      );
      expect(row?.kind).toBe('web');
    }

    // The cookie L3 set is the session's refresh token: the refresh reads it and rotates it.
    const refreshed = await webPost(
      '/auth/refresh',
      {},
      { cookie: `__Host-mm_refresh=${l3Cookie}` },
    );
    expect(refreshed.status).toBe(200);
    const next = cookieOf(refreshed);
    expect(next).toBeString();
    expect(next).not.toBe(l3Cookie);
    expect(
      (await access.verify(((await refreshed.json()) as { access_token: string }).access_token))!
        .sessionId,
    ).toBe(l3Session);

    // Bearer mode on the same server still answers the pair and sets no cookie.
    const bearer = await webApp.request('/v1/auth/password/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-platform': 'web',
        'cf-connecting-ip': IP,
      },
      body: JSON.stringify(credentials),
    });
    expect(bearer.status).toBe(200);
    expect(bearer.headers.get('set-cookie')).toBeNull();
    const pair = (await bearer.json()) as { refresh_token: string; access_token: string };
    expect(pair.refresh_token).toBeString();
    const pairSession = (await access.verify(pair.access_token))!.sessionId;
    redisKeys.add(reauthKey(pairSession)).add(sessionDenyKey(pairSession));
  });

  // P-0517: a pending sign-in stored before the change has no kind; its session is app, the safe
  // side (web checkout then needs a fresh web sign-in), in its row and its token.
  test('P-0517: a pending sign-in stored without a kind completes as an app session', async () => {
    const { email } = await newMember();
    // An address of its own, so this sign-in stays out of the file's `login.ip` budget.
    const ip = await freshIp();
    const own = { 'cf-connecting-ip': ip };
    const first = await post(
      '/auth/password/login',
      { email, password: PASSWORD, device_id: `device-${run}-oldpending` },
      own,
    );
    expect(first.status).toBe(200);
    const pending = (await first.json()) as { pending_token: string };
    trackPending(pending.pending_token);
    const key = pendingSignInKey(pending.pending_token);
    const stored = JSON.parse((await redis.get(key))!) as Record<string, unknown>;
    expect(stored.clientKind).toBe('app');
    delete stored.clientKind;
    await redis.set(key, JSON.stringify(stored));
    await redis.del(otpCooldownKey(destinationHash('email', email)));
    expect(
      (
        await post(
          '/auth/device/start',
          { pending_token: pending.pending_token, channel: 'email' },
          own,
        )
      ).status,
    ).toBe(202);
    const verified = await post(
      '/auth/device/verify',
      { pending_token: pending.pending_token, code: lastCode() },
      own,
    );
    expect(verified.status).toBe(200);
    const token = ((await verified.json()) as { access_token: string }).access_token;
    const principal = (await access.verify(token))!;
    redisKeys.add(reauthKey(principal.sessionId)).add(sessionDenyKey(principal.sessionId));
    expect(principal.clientKind).toBe('app');
    const [row] = await admin.db.execute<{ kind: string }>(
      sql`SELECT client_kind AS kind FROM sessions WHERE id = ${principal.sessionId}::uuid`,
    );
    expect(row?.kind).toBe('app');
  });

  test('P-0864 (GAP-MOD09-68): a device banned in A17 is refused at sign-in as device_unavailable, and its live session ends at the next refresh', async () => {
    const { email } = await newMember();
    const deviceId = `device-${run}-banned`;
    // Its own test address: one more sign-in from the run's address would pass `login.ip`'s
    // budget for the tests after it.
    const ip = await freshIp();
    const from = { 'cf-connecting-ip': ip };
    const body = (await signInNewDevice(email, deviceId, from)) as unknown as {
      refresh_token: string;
    };
    const hash = sha(deviceId);
    await admin.db.execute(sql`
      INSERT INTO risk_devices (fingerprint_hash, banned_at, ban_reason)
      VALUES (decode(${hash}, 'hex'), now(), 'Synthetic test ban')
      ON CONFLICT (fingerprint_hash) DO UPDATE SET banned_at = now()`);
    try {
      const refused = await post(
        '/auth/password/login',
        { email, password: PASSWORD, device_id: deviceId },
        from,
      );
      expect(refused.status).toBe(403);
      const problem = JSON.stringify(await refused.json());
      expect(problem).toContain('device_unavailable');
      expect(problem.toLowerCase()).not.toContain('ban');
      // Another device of the same member still signs in.
      const other = await post(
        '/auth/password/login',
        { email, password: PASSWORD, device_id: `device-${run}-unbanned` },
        from,
      );
      expect(other.status).not.toBe(403);

      // The banned phone's push token goes with its session at the refresh.
      const [banned] = await database.db.execute<{ id: string }>(sql`
        SELECT session_id::text AS id FROM refresh_tokens
         WHERE token_hash = decode(${sha(body.refresh_token)}, 'hex')`);
      await pushTokenOn(banned!.id);
      expect(await pushTokensOn(banned!.id)).toBe(1);
      const sessions = createSessionTokens({ database, redis, access, logger });
      expect((await sessions.refresh(body.refresh_token)) as unknown).toEqual({
        refused: 'unauthenticated',
      });
      const [ended] = await database.db.execute<{ reason: string | null }>(sql`
        SELECT s.revoke_reason AS reason FROM refresh_tokens t JOIN sessions s ON s.id = t.session_id
         WHERE t.token_hash = decode(${sha(body.refresh_token)}, 'hex')`);
      expect(ended?.reason).toBe('admin');
      expect(await pushTokensOn(banned!.id)).toBe(0);

      // Lifted: the device keeps its risk_devices row with no ban, and signs in and refreshes again.
      await admin.db.execute(sql`
        UPDATE risk_devices SET banned_at = NULL WHERE fingerprint_hash = decode(${hash}, 'hex')`);
      const again = await post(
        '/auth/password/login',
        { email, password: PASSWORD, device_id: deviceId },
        from,
      );
      expect(again.status).toBe(200);
      const back = (await again.json()) as { refresh_token: string; access_token: string };
      const { sessionId } = (await access.verify(back.access_token))!;
      redisKeys.add(reauthKey(sessionId)).add(sessionDenyKey(sessionId));
      const rotated = await sessions.refresh(back.refresh_token);
      expect(rotated).toMatchObject({ refreshToken: expect.any(String) });
      expect(rotated).not.toHaveProperty('refused');
    } finally {
      await admin.db.execute(
        sql`DELETE FROM risk_devices WHERE fingerprint_hash = decode(${hash}, 'hex')`,
      );
    }
  });

  test('signInMember with deviceProven confirms an unseen device in the same step', async () => {
    const { id } = await newMember();
    const [otp] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO otp_challenges (purpose, channel, user_id, destination_hash, destination_hint,
                                  code_hash, expires_at, max_attempts)
      VALUES ('phone_sign_in', 'sms', ${id}::uuid, ${Buffer.from(sha(`proof-${run}`), 'hex')},
              '•••• 0000', '$argon2id$synthetic', now() + interval '5 minutes', 3)
      RETURNING id::text AS id`);
    // Through the module's bound step, as API-06a and API-07 call it.
    const module = createSignInModule({
      database,
      appEnv: 'local',
      redis,
      core: createCredentialCore({
        database,
        redis,
        rateLimits,
        breach: { isBreached: () => Promise.resolve(false) },
        integrity: localIntegrityVerifier,
        logger,
      }),
      sessions: createSessionTokens({ database, redis, access, logger }),
      logger,
    });
    const outcome = await withMemberTx(database, id, (tx) =>
      module.signInMember(tx, {
        member: { id, status: 'active', onboardingStep: 10 },
        method: 'phone_otp',
        identifierHash: sha(PHONE),
        device: {
          fingerprintHash: sha(`device-${run}-l`),
          platform: 'android',
          clientKind: 'app',
          integrity: 'meets_device',
          ip: '192.0.2.7',
        },
        deviceProven: { otpChallengeId: otp!.id },
      }),
    );
    expect(outcome).toMatchObject({ kind: 'signed_in', newDevice: true });
    await outcome.afterCommit();
    const [session] = await admin.db.execute<{ method: string }>(sql`
      SELECT auth_method AS method FROM sessions WHERE user_id = ${id}::uuid`);
    expect(session!.method).toBe('phone_otp');
    expect(await attempts(id)).toEqual([{ success: true, failure: null, method: 'phone_otp' }]);
  });

  // P-1268 (TRX-1042): the staging credential-stuffing run's requests, sent through the route as
  // the CLI sends them, are recorded as `security.detect.credential_stuffing` counts them (failed
  // password sign-ins for a wrong credential, with the address), and the run reads its settings
  // and the detections without naming a network.
  test('P-1268: the stuffing run is recorded as the rule counts it; it reads settings and detections, counts only', async () => {
    const ip = await freshIp();
    const runId = `p1268${run}`;
    for (let i = 0; i < 3; i += 1) {
      const email = `stuffing-${runId}-${i}@example.invalid`;
      const subject = accountSubject(email);
      redisKeys.add(`rl:login.account:${subject}`).add(`lock:login.account:${subject}`);
      const pair = accountIpSubject(email, ip);
      redisKeys.add(`rl:login.account_ip:${pair}`).add(`lock:login.account_ip:${pair}`);
    }
    const since = new Date(Date.now() - 1000);
    try {
      const report = await withRemoteConfigForTest(
        { 'security.detect.credential_stuffing': { window_minutes: 60, threshold: 3 } },
        async () => {
          const settings = await readRunSettings(admin);
          expect(settings).toEqual({
            thresholds: { window_minutes: 60, threshold: 3 },
            limiter: { max: 50, windowSeconds: 900 },
          });
          return runStuffing(
            {
              send: async (body) =>
                (await post('/auth/password/login', body, { 'cf-connecting-ip': ip })).status,
              readSettings: () => Promise.resolve(settings),
              readDetections: (from) => readDetectionsSince(admin, from),
              now: () => new Date(),
              sleep: () => Promise.resolve(),
              log: () => {},
              runId,
            },
            { pastLimiter: false, rate: 20, count: 3, wait: false },
          );
        },
      );
      expect(report).toMatchObject({
        sent: 3,
        statuses: { '401': 3 },
        recorded: 3,
        outcome: 'not_waited',
      });
      const rows = await admin.db.execute<{
        method: string;
        reason: string;
        user_id: string | null;
      }>(sql`
        SELECT method, failure_reason AS reason, user_id::text AS user_id FROM login_attempts
         WHERE ip = ${ip}::inet AND NOT success AND created_at >= ${since.toISOString()}::timestamptz`);
      expect([...rows]).toEqual(
        Array.from({ length: 3 }, () => ({
          method: 'password',
          reason: 'invalid_credentials',
          user_id: null,
        })),
      );

      // A detection written for that network is read back with its counts, never its network.
      await admin.db.execute(sql`
        INSERT INTO security_detections (rule_key, subject_kind, subject_value, window_start,
                                         window_end, evidence)
        VALUES ('credential_stuffing', 'ip_prefix', ${`${ip.split('.').slice(0, 3).join('.')}.0/24`},
                date_trunc('hour', now()), date_trunc('hour', now()) + interval '1 hour',
                '{"attempts": 3, "accounts": 3}'::jsonb)`);
      const detections = await readDetectionsSince(admin, since);
      const mine = detections.filter((d) => d.rule === 'credential_stuffing');
      expect(mine.at(-1)!.evidence).toEqual({ attempts: 3, accounts: 3 });
      expect(JSON.stringify(detections)).not.toContain(ip.split('.').slice(0, 3).join('.'));
    } finally {
      await admin.db.execute(
        sql`DELETE FROM security_detections WHERE subject_value = ${`${ip.split('.').slice(0, 3).join('.')}.0/24`}`,
      );
      await admin.db.execute(sql`DELETE FROM login_attempts WHERE ip = ${ip}::inet`);
    }
  });
});

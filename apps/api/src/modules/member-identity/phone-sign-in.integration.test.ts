import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync, randomInt } from 'node:crypto';
import { sessionDenyKey } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createPolicyStore,
  createRedisRateLimiter,
  ipCounterKey,
  postgresPolicySource,
  rateLimitKeys,
  type RateLimits,
} from '../../platform/rate-limit';
import type { CodePhoneSender } from './application/member-sign-in';
import type { SimSwapSignal } from './application/sim-swap';
import { destinationHash, OTP_VERIFY_IP_POLICY } from './domain/otp';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  createCredentialCore,
  createPhoneSignInModule,
  createSessionTokens,
  createSignInModule,
  mountPhoneSignInRoutes,
  mountTokenRoutes,
  reauthKey,
  webSessionGuard,
  type WebSessionOptions,
} from './index';
import { localIntegrityVerifier, otpCooldownKey } from './infrastructure/credential-adapters';

// Integration: MOD-03-API-07 through the HTTP routes, on the local PostgreSQL and Redis. Every
// member and number is made for this run and removed after it. Numbers are synthetic: `+2340000…`
// is not a dialable Nigerian number.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Phone sign-in tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI');
}

const logger = createLogger('error');
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
/** A test address per run (RFC 2544 benchmark range), so the per-IP policy counts this run alone. */
const IP = `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// P-1317 (TRX-1091; merge-group run 52760557807): a case's own address and every number come from
// a counter over a per-run base, never a fresh random draw. Random draws could hand a later case
// the address the 20-starts case had used up, and its start answered 429 from
// `otp.phone_start.ip`. The base only keeps runs apart; inside a run no two draws repeat.
const IP_BASE = randomInt(0, 65_536 - 1_024);
let ipCount = 0;
/** The next address in 198.19.0.0/16 (RFC 2544) that no other case in this run uses. */
const nextIp = () => {
  ipCount += 1;
  const k = IP_BASE + ipCount;
  return `198.19.${k >> 8}.${k & 255}`;
};
const NUMBER_BASE = randomInt(1_000_000, 9_999_999 - 100_000);
let numberCount = 0;
/** Every Redis key the per-address policies of these routes keep for `ip`, hashed as they are. */
const ipLimitKeys = (ip: string) =>
  ['otp.phone_start.ip', OTP_VERIFY_IP_POLICY].flatMap((policy) => {
    const { counter, lock } = rateLimitKeys(policy, sha(ipCounterKey(ip)));
    return [counter, lock];
  });

/** The codes the fake sender was asked to send, newest last. */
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
const sent: { to: string; code: string; purpose: string; channel: string }[] = [];
const phoneSender: CodePhoneSender = {
  send: (input) => {
    sent.push({ to: input.to, code: input.code, purpose: input.purpose, channel: input.channel });
    return Promise.resolve();
  },
};
const otherCode = (code: string) => (code === '000000' ? '000001' : '000000');

type Body = Record<string, unknown>;

describe.skipIf(!ready)('phone sign-in through the routes (MOD-03-API-07)', () => {
  let database: Database;
  let admin: Database;
  let redis: RedisClient;
  let rateLimits: RateLimits;
  const members: string[] = [];
  const numbers: string[] = [];
  const redisKeys = new Set<string>(ipLimitKeys(IP));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const access = createAccessTokens(
    accessTokenKeysFromEnv({
      JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    })!,
    accessTokenIssuer('local'),
  );

  const appWith = (
    withSender: boolean | CodePhoneSender,
    ip = IP,
    {
      appEnv = 'local',
      simSwap,
      web,
    }: { appEnv?: string; simSwap?: SimSwapSignal; web?: WebSessionOptions } = {},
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
      redis,
      core,
      sessions,
      logger,
      senders: {},
      appEnv,
      ...(simSwap ? { simSwap } : {}),
    });
    const phone = createPhoneSignInModule({
      database,
      core,
      signIn,
      appEnv,
      logger,
      ...(withSender ? { sender: withSender === true ? phoneSender : withSender } : {}),
      ...(simSwap ? { simSwap } : {}),
    });
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    // The web app's cookie session (MOD-03-API-09), as the member surface mounts it.
    if (web) {
      v1.use('*', webSessionGuard(web));
      mountTokenRoutes(v1, { tokens: sessions, web });
    }
    mountPhoneSignInRoutes(v1, { rateLimits, phone, ...(web ? { web } : {}) });
    app.route('/', v1);
    return { app, ip };
  };
  let current: ReturnType<typeof appWith>;

  // `target` defaults to the shared `current`; a test that must not follow a later test's
  // reassignment of `current` (one still running after its timeout) passes its own app.
  const post = async (path: string, body: unknown, target = current) => {
    const res = await target.app.request(`/v1${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-platform': 'android',
        'cf-connecting-ip': target.ip,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Body };
  };

  let n = 0;
  const fresh = (what: string) => {
    n += 1;
    return `${what}-${run}-${n}`;
  };

  /**
   * An address of the case's own (`nextIp`), so the per-IP policies never add up across cases.
   * Its counters are cleared first, so a key left by an earlier run cannot count here either.
   */
  const freshIp = async () => {
    const ip = nextIp();
    for (const key of ipLimitKeys(ip)) {
      redisKeys.add(key);
      await redis.del(key);
    }
    return ip;
  };

  /** A synthetic number, with every Redis key its codes may leave. */
  const number = () => {
    numberCount += 1;
    const e164 = `+2340000${NUMBER_BASE + numberCount}`;
    numbers.push(e164);
    const hash = destinationHash('sms', e164);
    redisKeys.add(otpCooldownKey(hash));
    for (const policy of ['otp.send', 'otp.verify.sms']) {
      redisKeys.add(`rl:${policy}:${hash}`).add(`lock:${policy}:${hash}`);
    }
    return e164;
  };

  /** A member whose number signs in unless `enabled` is false. */
  const phoneMember = async ({ enabled = true }: { enabled?: boolean } = {}) => {
    const email = `${fresh('phone')}@example.test`;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, email_verified_at, locale)
      VALUES (${email}, 'Synthetic', 'active', 10, now(), 'pcm')
      RETURNING id::text AS id`);
    const id = row!.id;
    members.push(id);
    const e164 = number();
    await admin.db.execute(sql`
      INSERT INTO phone_numbers (user_id, e164, country, verified_at, verified_channel,
                                 sign_in_enabled)
      VALUES (${id}::uuid, ${e164}, 'NG', now(), 'sms', ${enabled})`);
    return { id, e164 };
  };

  const start = (e164: string, extra: Body = {}, target = current) =>
    post('/auth/phone/start', { e164, device_id: fresh('device'), ...extra }, target);

  const verify = (challengeId: unknown, code: string, extra: Body = {}) =>
    post('/auth/phone/verify', {
      challenge_id: challengeId,
      code,
      device_id: fresh('device'),
      ...extra,
    });

  beforeAll(async () => {
    database = createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    redis = new RedisClient(redisUrl!);
    const policies = createPolicyStore(postgresPolicySource(database));
    await policies.reload();
    rateLimits = { policies, limiter: createRedisRateLimiter(redis) };
    for (const key of ipLimitKeys(IP)) await redis.del(key);
    current = appWith(true);
  });

  afterAll(async () => {
    const hashes = numbers.map((e164) => sql`${Buffer.from(destinationHash('sms', e164), 'hex')}`);
    if (hashes.length > 0) {
      const list = sql.join(hashes, sql`, `);
      await admin.db.execute(sql`DELETE FROM login_attempts WHERE identifier_hash IN (${list})`);
      await admin.db.execute(sql`DELETE FROM otp_challenges WHERE destination_hash IN (${list})`);
      await admin.db.execute(sql`DELETE FROM account_lockouts WHERE subject_hash IN (${list})`);
    }
    if (members.length > 0) {
      const ids = sql.join(
        members.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
      for (const table of ['login_attempts', 'notifications']) {
        await admin.db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE user_id IN (${ids})`);
      }
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE id IN (${ids})`),
        adminUrl,
      );
    }
    for (const key of redisKeys) await redis.del(key);
    redis.close();
    await Promise.all([database.close(), admin.close()]);
  });

  test('P-0864 (GAP-MOD09-68): a device banned in A17 is refused at phone start as device_unavailable; no SMS is sent', async () => {
    const member = await phoneMember();
    const deviceId = fresh('device');
    const hash = createHash('sha256').update(deviceId).digest('hex');
    const unban = await banDevice(admin, hash);
    try {
      const before = sent.length;
      const refused = await start(member.e164, { device_id: deviceId });
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).toContain('device_unavailable');
      expect(sent.slice(before)).toEqual([]);
    } finally {
      await unban();
    }
  });

  test('P-0864 (GAP-MOD09-68): a device banned between phone start and verify is refused at verify as device_unavailable; no session', async () => {
    const member = await phoneMember();
    const deviceId = fresh('device');
    // Its own address: one more start from the run's address would pass its per-IP budget.
    const ip = await freshIp();
    current = appWith(true, ip);
    let unban: () => Promise<unknown> = () => Promise.resolve();
    try {
      const started = await start(member.e164, { device_id: deviceId });
      expect(started.status).toBe(202);
      unban = await banDevice(admin, createHash('sha256').update(deviceId).digest('hex'));
      const refused = await verify(started.body.challenge_id, sent.at(-1)!.code, {
        device_id: deviceId,
      });
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).toContain('device_unavailable');
      const sessions = await admin.db.execute(sql`
        SELECT 1 FROM sessions WHERE user_id = ${member.id}::uuid`);
      expect(sessions.length).toBe(0);
    } finally {
      await unban();
      current = appWith(true);
    }
  });

  test('a number that signs in: an SMS code, and the code signs in on this device', async () => {
    const member = await phoneMember();
    const before = sent.length;
    const started = await start(member.e164);
    expect(started.status).toBe(202);
    expect(started.body).toEqual({
      challenge_id: expect.any(String),
      destination_hint: `•••• ${member.e164.slice(-4)}`,
      resend_at: expect.any(String),
      expires_at: expect.any(String),
    });
    expect(sent.slice(before)).toEqual([
      { to: member.e164, code: expect.any(String), purpose: 'phone_sign_in', channel: 'sms' },
    ]);

    const res = await verify(started.body.challenge_id, sent.at(-1)!.code);
    expect(res.status).toBe(200);
    // The code proved the device: no second step (GAP-MOD03-38).
    expect(res.body).toMatchObject({ status: 'signed_in', new_device: true });
    const { sessionId } = (await access.verify(res.body.access_token as string))!;
    redisKeys.add(reauthKey(sessionId)).add(sessionDenyKey(sessionId));
    const [session] = await admin.db.execute<{ method: string }>(sql`
      SELECT auth_method AS method FROM sessions WHERE user_id = ${member.id}::uuid`);
    expect(session).toEqual({ method: 'phone_otp' });
    const [challenge] = await admin.db.execute<{ alerted: boolean; otp: boolean }>(sql`
      SELECT alert_email_sent_at IS NOT NULL AS alerted, otp_challenge_id IS NOT NULL AS otp
        FROM new_device_challenges WHERE user_id = ${member.id}::uuid`);
    // The new-device alert is still sent.
    expect(challenge).toEqual({ alerted: true, otp: true });
    const rows = await admin.db.execute<{ success: boolean; method: string; hash: string }>(sql`
      SELECT success, method, encode(identifier_hash, 'hex') AS hash FROM login_attempts
       WHERE user_id = ${member.id}::uuid`);
    expect([...rows]).toEqual([
      { success: true, method: 'phone_otp', hash: destinationHash('sms', member.e164) },
    ]);
    // The code is spent: a replay is 410 and opens no second session.
    const again = await verify(started.body.challenge_id, sent.at(-1)!.code);
    expect(again.status).toBe(410);
    const sessions = await admin.db.execute(sql`
      SELECT 1 FROM sessions WHERE user_id = ${member.id}::uuid`);
    expect(sessions.length).toBe(1);
  });

  test('an unknown number gets the same answer and a decoy, never an SMS', async () => {
    const e164 = number();
    const before = sent.length;
    const started = await start(e164);
    expect(started.status).toBe(202);
    expect(Object.keys(started.body).sort()).toEqual([
      'challenge_id',
      'destination_hint',
      'expires_at',
      'resend_at',
    ]);
    expect(sent.length).toBe(before);
    const [decoy] = await admin.db.execute<{ member: boolean; purpose: string }>(sql`
      SELECT user_id IS NOT NULL AS member, purpose::text AS purpose FROM otp_challenges
       WHERE id = ${started.body.challenge_id as string}::uuid`);
    expect(decoy).toEqual({ member: false, purpose: 'phone_sign_in' });
  });

  test('wrong codes answer alike for a real number and a decoy: 2, 1, then locked', async () => {
    const member = await phoneMember();
    const real = await start(member.e164);
    const code = sent.at(-1)!.code;
    const decoy = await start(number());
    for (const [challenge, wrong] of [
      [real.body.challenge_id, otherCode(code)],
      [decoy.body.challenge_id, '000000'],
    ] as const) {
      const first = await verify(challenge, wrong);
      expect([first.status, first.body.reason, first.body.tries_left]).toEqual([
        422,
        'code_wrong',
        2,
      ]);
      expect((await verify(challenge, wrong)).body.tries_left).toBe(1);
      const third = await verify(challenge, wrong);
      expect([third.status, third.body.reason]).toEqual([423, 'locked']);
    }
    // Locked: even the right code waits.
    expect((await verify(real.body.challenge_id, code)).status).toBe(423);
  });

  test('a number with phone sign-in off is a decoy too', async () => {
    const member = await phoneMember({ enabled: false });
    const before = sent.length;
    expect((await start(member.e164)).status).toBe(202);
    expect(sent.length).toBe(before);
  });

  // R15 (gate check, 10 Dec 2026): an unverified number never signs in, and a changed number does
  // not carry phone sign-in over. SIM swap is GAP-MOD03-77.
  /** Runs `body` on an app with an address of its own, outside the file's 20-an-hour budget. */
  const ownAddress = async (body: () => Promise<void>) => {
    const ip = await freshIp();
    current = appWith(true, ip);
    try {
      await body();
    } finally {
      current = appWith(true);
    }
  };

  test('an unverified number is a decoy, and cannot be switched on for sign-in', () =>
    ownAddress(async () => {
      const member = await phoneMember({ enabled: false });
      await admin.db.execute(sql`
      UPDATE phone_numbers SET verified_at = NULL, verified_channel = NULL
      WHERE user_id = ${member.id}::uuid`);
      const before = sent.length;
      const started = await start(member.e164);
      expect(started.status).toBe(202);
      expect(sent.length).toBe(before);
      // The schema refuses sign-in on a number that was never verified.
      await expect(
        (async () =>
          admin.db.execute(sql`
        UPDATE phone_numbers SET sign_in_enabled = true WHERE user_id = ${member.id}::uuid`))(),
      ).rejects.toThrow();
    }));

  test('a changed number does not sign in until it is switched on; the old one no longer does', () =>
    ownAddress(async () => {
      const member = await phoneMember();
      // The change as the schema records it: the old row released (its flag left on, so the lookup
      // itself must skip it), the new one verified with sign-in off by default.
      const next = number();
      await admin.db.execute(sql`
      UPDATE phone_numbers SET released_at = now()
      WHERE user_id = ${member.id}::uuid AND released_at IS NULL`);
      await admin.db.execute(sql`
      INSERT INTO phone_numbers (user_id, e164, country, verified_at, verified_channel)
      VALUES (${member.id}::uuid, ${next}, 'NG', now(), 'sms')`);
      const before = sent.length;
      expect((await start(member.e164)).status).toBe(202);
      expect((await start(next)).status).toBe(202);
      expect(sent.length).toBe(before);
      // Switched on for the new number, it signs in by SMS.
      await admin.db.execute(sql`
      UPDATE phone_numbers SET sign_in_enabled = true
      WHERE user_id = ${member.id}::uuid AND released_at IS NULL`);
      await redis.del(otpCooldownKey(destinationHash('sms', next)));
      expect((await start(next)).status).toBe(202);
      expect(sent.length).toBe(before + 1);
    }));

  test('one code a minute per number, for any number (rule 6)', async () => {
    const member = await phoneMember();
    expect((await start(member.e164)).status).toBe(202);
    const real = await start(member.e164);
    const unknown = number();
    expect((await start(unknown)).status).toBe(202);
    const decoy = await start(unknown);
    expect([real.status, real.body.reason]).toEqual([409, 'cooldown']);
    expect([decoy.status, decoy.body.reason]).toEqual([409, 'cooldown']);
  });

  test('a number that stops signing in before verify signs nobody in', async () => {
    const member = await phoneMember();
    const started = await start(member.e164);
    await admin.db.execute(sql`
      UPDATE phone_numbers SET sign_in_enabled = false WHERE user_id = ${member.id}::uuid`);
    const res = await verify(started.body.challenge_id, sent.at(-1)!.code);
    expect([res.status, res.body.reason]).toEqual([410, 'code_expired']);
    const sessions = await admin.db.execute(sql`
      SELECT 1 FROM sessions WHERE user_id = ${member.id}::uuid`);
    expect(sessions.length).toBe(0);
  });

  test('a failing or stalled sender still answers 202 at once, as for any number', async () => {
    const senders: CodePhoneSender[] = [
      { send: () => Promise.reject(new Error('vendor down')) },
      // Never settles: a start that waited on the SMS would never answer.
      { send: () => new Promise<void>(() => undefined) },
    ];
    try {
      for (const sender of senders) {
        const member = await phoneMember();
        current = appWith(sender);
        const started = await start(member.e164);
        expect(started.status).toBe(202);
        expect(Object.keys(started.body).sort()).toEqual([
          'challenge_id',
          'destination_hint',
          'expires_at',
          'resend_at',
        ]);
      }
    } finally {
      current = appWith(true);
    }
  });

  test('a number replaced after the code was sent signs nobody in', async () => {
    const member = await phoneMember();
    const started = await start(member.e164);
    await admin.db.execute(sql`
      UPDATE phone_numbers SET e164 = ${number()} WHERE user_id = ${member.id}::uuid`);
    const res = await verify(started.body.challenge_id, sent.at(-1)!.code);
    expect([res.status, res.body.reason]).toEqual([410, 'code_expired']);
    const sessions = await admin.db.execute(sql`
      SELECT 1 FROM sessions WHERE user_id = ${member.id}::uuid`);
    expect(sessions.length).toBe(0);
  });

  test('an unknown challenge id is 410; a bad number or id is 422', async () => {
    expect((await verify(crypto.randomUUID(), '123456')).status).toBe(410);
    expect((await verify('not-a-uuid', '123456')).status).toBe(422);
    expect((await start('08030000000')).status).toBe(422);
  });

  test('integrity is checked at both steps; a refusal is recorded', async () => {
    const member = await phoneMember();
    const refused = await start(member.e164, { integrity_token: 'local:failed' });
    expect([refused.status, refused.body.reason]).toEqual([403, 'integrity_failed']);
    const started = await start(member.e164);
    const code = sent.at(-1)!.code;
    const blocked = await verify(started.body.challenge_id, code, {
      integrity_token: 'local:failed',
    });
    expect(blocked.status).toBe(403);
    const rows = await admin.db.execute<{ failure: string; method: string }>(sql`
      SELECT failure_reason AS failure, method FROM login_attempts
       WHERE identifier_hash = ${Buffer.from(sha(member.e164), 'hex')}`);
    expect([...rows]).toEqual([{ failure: 'integrity_failed', method: 'phone_otp' }]);
    // The code was not spent by the refused try.
    const res = await verify(started.body.challenge_id, code);
    expect(res.status).toBe(200);
    const { sessionId } = (await access.verify(res.body.access_token as string))!;
    redisKeys.add(reauthKey(sessionId)).add(sessionDenyKey(sessionId));
  });

  // P-0566 (merge-group run 49540261056): 21 real starts (limiter, challenge write, code send) ran
  // past bun's 5 s default on a CI runner; the loop went on after the timeout, the next test
  // reassigned `current` to its own fresh address, and the 21st start answered 202 there. The
  // limiter was right. So every call here goes to this test's own app, and the test has a budget
  // that fits 21 sequential starts on a slow runner. The 20 and the 21st stay real requests.
  test(
    '20 starts an hour from one address; the 21st is 429 (GAP-MOD03-37)',
    async () => {
      const ip = await freshIp();
      const here = appWith(true, ip);
      for (let i = 0; i < 20; i += 1) {
        expect((await start(number(), {}, here)).status).toBe(202);
      }
      const limited = await start(number(), {}, here);
      expect([limited.status, limited.body.reason]).toEqual([429, 'rate_limited']);
    },
    { timeout: 30_000 },
  );

  // MOD-03-API-followup-web-cookie-mode-remaining (P-0211; rule 28, TRX-145, closes GAP-MOD03-80):
  // phone verify answers the web app in cookie mode, as L1 and L3 do.
  test('web mode: verify sets the refresh cookie, answers no refresh token, and it refreshes', async () => {
    const ip = await freshIp();
    current = appWith(true, ip, {
      web: { appEnv: 'staging', allowedOrigins: ['https://pay.example.test'] },
    });
    const webHeaders = {
      'x-client-platform': 'web',
      'x-client-mode': 'web',
      'x-csrf': '1',
      origin: 'https://pay.example.test',
    };
    const webPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      current.app.request(`/v1${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': ip,
          ...webHeaders,
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const cookieOf = (res: Response) =>
      /^__Host-mm_refresh=([^;]+);/.exec(res.headers.get('set-cookie') ?? '')?.[1];
    try {
      const member = await phoneMember();
      const started = await start(member.e164);
      expect(started.status).toBe(202);
      const body = {
        challenge_id: started.body.challenge_id,
        code: sent.at(-1)!.code,
        device_id: fresh('device'),
      };
      // Without X-CSRF the call is refused before any work: the code is still good after.
      const noCsrf = await webPost('/auth/phone/verify', body, { 'x-csrf': '' });
      expect(noCsrf.status).toBe(403);
      expect(((await noCsrf.json()) as Body).reason).toBe('csrf_failed');

      const res = await webPost('/auth/phone/verify', body);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('set-cookie')).toContain('HttpOnly');
      const text = await res.text();
      expect(text).not.toContain('refresh_token"');
      const answer = JSON.parse(text) as Body;
      expect(answer).toMatchObject({ status: 'signed_in', new_device: true });
      const cookie = cookieOf(res)!;
      expect(cookie).toBeString();
      const { sessionId } = (await access.verify(answer.access_token as string))!;
      redisKeys.add(reauthKey(sessionId)).add(sessionDenyKey(sessionId));
      // The cookie is the session's refresh token: the refresh reads it and rotates it.
      const refreshed = await webPost(
        '/auth/refresh',
        {},
        { cookie: `__Host-mm_refresh=${cookie}` },
      );
      expect(refreshed.status).toBe(200);
      expect(cookieOf(refreshed)).not.toBe(cookie);
      const next = (await refreshed.json()) as { access_token: string };
      expect((await access.verify(next.access_token))!.sessionId).toBe(sessionId);

      // Bearer mode on the same server: the pair in the body, no cookie.
      const other = await phoneMember();
      const again = await start(other.e164);
      const bearer = await current.app.request('/v1/auth/phone/verify', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-client-platform': 'android',
          'cf-connecting-ip': ip,
        },
        body: JSON.stringify({
          challenge_id: again.body.challenge_id,
          code: sent.at(-1)!.code,
          device_id: fresh('device'),
        }),
      });
      expect(bearer.status).toBe(200);
      expect(bearer.headers.get('set-cookie')).toBeNull();
      const pair = (await bearer.json()) as Body;
      expect(pair).toHaveProperty('refresh_token');
      const bearerSession = (await access.verify(pair.access_token as string))!.sessionId;
      redisKeys.add(reauthKey(bearerSession)).add(sessionDenyKey(bearerSession));
    } finally {
      current = appWith(true);
    }
  });

  test('web mode on a server without the cookie options is 503, and the code is not spent', async () => {
    const member = await phoneMember();
    const started = await start(member.e164);
    const body = {
      challenge_id: started.body.challenge_id,
      code: sent.at(-1)!.code,
      device_id: fresh('device'),
    };
    const res = await current.app.request('/v1/auth/phone/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-platform': 'web',
        'cf-connecting-ip': current.ip,
        'x-client-mode': 'web',
      },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as Body).reason).toBe('dependency_unavailable');
    // The same code signs in in bearer mode.
    const ok = await post('/auth/phone/verify', body);
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveProperty('refresh_token');
    const { sessionId } = (await access.verify(ok.body.access_token as string))!;
    redisKeys.add(reauthKey(sessionId)).add(sessionDenyKey(sessionId));
  });

  test('without an SMS sender both routes answer 503 for every number', async () => {
    const member = await phoneMember();
    current = appWith(false);
    try {
      expect((await start(member.e164)).status).toBe(503);
      expect((await start(number())).status).toBe(503);
      expect((await verify(crypto.randomUUID(), '123456')).status).toBe(503);
    } finally {
      current = appWith(true);
    }
  });

  describe('the SIM-swap signal and the production block (rule 15; GAP-MOD03-77)', () => {
    /** Numbers the stub vendor reports as swapped; `down` makes every check throw. */
    const swappedNumbers = new Set<string>();
    let down = false;
    const asked: string[] = [];
    const vendor: SimSwapSignal = {
      vendor: 'test-vendor',
      recentSwap: (e164) => {
        asked.push(e164);
        return down
          ? Promise.reject(new Error('vendor down'))
          : Promise.resolve(swappedNumbers.has(e164));
      },
    };
    const numberRow = async (memberId: string) => {
      const [row] = await admin.db.execute<{ enabled: boolean; swapped: boolean }>(sql`
        SELECT sign_in_enabled AS enabled, sim_swap_detected_at IS NOT NULL AS swapped
          FROM phone_numbers WHERE user_id = ${memberId}::uuid AND released_at IS NULL`);
      return row!;
    };
    /** The start-time check runs off the request path: wait for its write. */
    const settled = async (memberId: string) => {
      for (let i = 0; i < 50 && !(await numberRow(memberId)).swapped; i += 1) {
        await Bun.sleep(20);
      }
      return numberRow(memberId);
    };
    const challengesFor = async (e164: string) =>
      (
        await admin.db.execute(sql`
          SELECT 1 FROM otp_challenges
           WHERE destination_hash = ${Buffer.from(destinationHash('sms', e164), 'hex')}`)
      ).length;
    const sessionsOf = async (memberId: string) =>
      (await admin.db.execute(sql`SELECT 1 FROM sessions WHERE user_id = ${memberId}::uuid`))
        .length;

    test('a recent swap at start: the same 202, no SMS, and the number stops signing in', async () => {
      const member = await phoneMember();
      swappedNumbers.add(member.e164);
      current = appWith(true, await freshIp(), { simSwap: vendor });
      try {
        const before = sent.length;
        const started = await start(member.e164);
        expect(started.status).toBe(202);
        expect(Object.keys(started.body).sort()).toEqual([
          'challenge_id',
          'destination_hint',
          'expires_at',
          'resend_at',
        ]);
        expect(await settled(member.id)).toEqual({ enabled: false, swapped: true });
        expect(sent.length).toBe(before);
        expect(asked).toContain(member.e164);
      } finally {
        current = appWith(true);
      }
    });

    test('a swap found at verify: 410, no session, and the number stops signing in', async () => {
      const member = await phoneMember();
      current = appWith(true, await freshIp(), { simSwap: vendor });
      try {
        const started = await start(member.e164);
        // No swap yet: the code is sent once the check has answered.
        for (let i = 0; i < 50 && sent.at(-1)?.to !== member.e164; i += 1) await Bun.sleep(20);
        expect(sent.at(-1)?.to).toBe(member.e164);
        swappedNumbers.add(member.e164);
        const res = await verify(started.body.challenge_id, sent.at(-1)!.code);
        expect([res.status, res.body.reason]).toEqual([410, 'code_expired']);
        expect(await sessionsOf(member.id)).toBe(0);
        expect(await numberRow(member.id)).toEqual({ enabled: false, swapped: true });
      } finally {
        current = appWith(true);
      }
    });

    test('a signal that cannot answer fails closed: no SMS at start, 503 at verify', async () => {
      current = appWith(true, await freshIp(), { simSwap: vendor });
      try {
        const blind = await phoneMember();
        down = true;
        const before = sent.length;
        expect((await start(blind.e164)).status).toBe(202);
        await Bun.sleep(100);
        expect(sent.length).toBe(before);
        // Not knowing is not a swap: the number is left as it was.
        expect(await numberRow(blind.id)).toEqual({ enabled: true, swapped: false });

        // A code sent while the vendor answered, then verified while it cannot.
        const member = await phoneMember();
        down = false;
        const started = await start(member.e164);
        for (let i = 0; i < 50 && sent.at(-1)?.to !== member.e164; i += 1) await Bun.sleep(20);
        down = true;
        const res = await verify(started.body.challenge_id, sent.at(-1)!.code);
        expect([res.status, res.body.reason]).toEqual([503, 'dependency_unavailable']);
        expect(await sessionsOf(member.id)).toBe(0);
        expect(await numberRow(member.id)).toEqual({ enabled: true, swapped: false });
      } finally {
        down = false;
        current = appWith(true);
      }
    });

    test('production without a vendor: both routes 404 feature_disabled, nothing written', async () => {
      const member = await phoneMember();
      for (const simSwap of [undefined, { vendor: null, recentSwap: vendor.recentSwap }]) {
        current = appWith(true, await freshIp(), {
          appEnv: 'production',
          ...(simSwap ? { simSwap } : {}),
        });
        try {
          const before = sent.length;
          const askedBefore = asked.length;
          for (const e164 of [member.e164, number()]) {
            const res = await start(e164);
            expect([res.status, res.body.reason]).toEqual([404, 'feature_disabled']);
          }
          const verified = await verify(crypto.randomUUID(), '123456');
          expect([verified.status, verified.body.reason]).toEqual([404, 'feature_disabled']);
          expect(sent.length).toBe(before);
          expect(asked.length).toBe(askedBefore);
          expect(await challengesFor(member.e164)).toBe(0);
        } finally {
          current = appWith(true);
        }
      }
    });

    test('production with a vendor, and every other environment without one, sign in', async () => {
      const cases: { appEnv: string; simSwap?: SimSwapSignal }[] = [
        { appEnv: 'production', simSwap: vendor },
        { appEnv: 'staging' },
        { appEnv: 'demo' },
        { appEnv: 'dev' },
        { appEnv: 'local' },
      ];
      for (const { appEnv, simSwap } of cases) {
        const member = await phoneMember();
        current = appWith(true, await freshIp(), { appEnv, ...(simSwap ? { simSwap } : {}) });
        try {
          const started = await start(member.e164);
          expect(started.status).toBe(202);
          for (let i = 0; i < 50 && sent.at(-1)?.to !== member.e164; i += 1) await Bun.sleep(20);
          const res = await verify(started.body.challenge_id, sent.at(-1)!.code);
          expect([appEnv, res.status]).toEqual([appEnv, 200]);
          const { sessionId } = (await access.verify(res.body.access_token as string))!;
          redisKeys.add(reauthKey(sessionId)).add(sessionDenyKey(sessionId));
        } finally {
          current = appWith(true);
        }
      }
    });
  });
});

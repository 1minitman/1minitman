import { createDatabase, type Database } from '@1minitman/db';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createHash, randomInt } from 'node:crypto';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  createRedisRateLimiter,
  ipCounterKey,
  postgresPolicySource,
  rateLimitKeys,
  type RateLimits,
} from '../../platform/rate-limit';
import type { CodeEmailSender } from './application/credential-ports';
import { createPasswordReset, type PasswordResetDeps } from './application/password-reset';
import { destinationHash, OTP_VERIFY_IP_POLICY } from './domain/otp';
import { mountResetRoutes } from './http/reset-routes';
import type { WebSessionOptions } from './http/web-session';
import { createCredentialCore } from './index';
import { localIntegrityVerifier, otpCooldownKey } from './infrastructure/credential-adapters';
import { createCredentialConfig } from './infrastructure/credential-store';
import { createRedisResetTokens, createResetStore } from './infrastructure/reset-store';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { CODE_PARAM_COLUMN, outboxCodeEmailSender } from './infrastructure/code-email-sender';

// MOD-03-API-05 on PostgreSQL and Redis (GAP-MOD03-23, TRX-143): the reset routes over the real
// credential core, store and token keys; the code email and the session ports are recorders.
// Members, challenges, resets and keys made here are removed afterwards.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10);
const BREACHED = 'a breached synthetic passphrase';
const NEW_PASSWORD = 'a fresh synthetic passphrase';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// P-1361 (TRX-1136): an address that meets the Redis-backed `reset.start.ip` limit (10 an hour)
// comes from a counter over one random base per run, never a fresh random draw. A random draw
// could hand this run an address an earlier run had already used up within the hour, and its
// start answered 429 before the cap. The base only keeps runs apart; inside a run no two repeat.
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
  ['reset.start.ip', OTP_VERIFY_IP_POLICY].flatMap((policy) => {
    const { counter, lock } = rateLimitKeys(policy, sha(ipCounterKey(ip)));
    return [counter, lock];
  });

describe.skipIf(!ready)('password reset on PostgreSQL and Redis (MOD-03-API-05)', () => {
  let database: Database;
  let admin: Database;
  let redis: RedisClient;
  let rateLimits: RateLimits;
  const sent: { to: string; code: string; locale: string }[] = [];
  const ended: string[] = [];
  /** Each end's member and whether the old password was still set at that moment. */
  const endings: { memberId: string; oldPassword: boolean }[] = [];
  const started: string[] = [];
  const addresses: string[] = [];
  /** The limiter keys of every address a case used, deleted after the run. */
  const ipKeys = new Set<string>();
  let failEnd = false;

  const sender: CodeEmailSender = {
    send: (input) => {
      sent.push({ to: input.to, code: input.code, locale: input.locale });
      return Promise.resolve();
    },
  };
  const sessions = {
    ender: {
      endAll: async (memberId: string) => {
        if (failEnd) throw new Error('deny list down');
        ended.push(memberId);
        const rows = await database.db.execute(sql`
          SELECT 1 FROM password_credentials
           WHERE user_id = ${memberId}::uuid AND password_hash = '$argon2id$synthetic-old'`);
        endings.push({ memberId, oldPassword: rows.length > 0 });
      },
    },
    starter: {
      start: ({ memberId }: { memberId: string }) => {
        started.push(memberId);
        return Promise.resolve({
          accessToken: 'header.claims.signature',
          accessTokenExpiresAt: new Date('2026-12-09T12:15:00.000Z'),
          refreshToken: 'r'.repeat(43),
          refreshTokenExpiresAt: new Date('2027-01-08T12:00:00.000Z'),
        });
      },
    },
  };

  const coreOf = () =>
    createCredentialCore({
      database,
      redis,
      rateLimits,
      breach: { isBreached: (p) => Promise.resolve(p === BREACHED) },
      integrity: localIntegrityVerifier,
      logger: createLogger('error'),
    });
  const appWith = (
    overrides: Partial<PasswordResetDeps> = {},
    wired = true,
    web?: WebSessionOptions,
    // P-1049: the start's caps, as the member surface mounts them (or a store of the test's own).
    limited: boolean | RateLimits = false,
  ) => {
    const core = coreOf();
    const config = createCredentialConfig(database);
    const reset = createPasswordReset({
      otp: core.otp,
      store: createResetStore(database),
      tokens: createRedisResetTokens(redis),
      newPassword: core.newPassword,
      otpTtlMinutes: () => config.otpTtlMinutes(),
      sender,
      sessions,
      ...overrides,
    });
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountResetRoutes(v1, {
      ...(wired ? { reset } : {}),
      ...(web ? { web } : {}),
      ...(limited === true ? { rateLimits } : limited ? { rateLimits: limited } : {}),
    });
    app.route('/', v1);
    return app;
  };
  let app: ReturnType<typeof appWith>;

  const post = (path: string, body: unknown, target = app, extra: Record<string, string> = {}) =>
    target.request(`/v1/auth/password/reset/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.7',
        ...extra,
      },
      body: JSON.stringify(body),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

  let n = 0;
  const address = () => {
    n += 1;
    const email = `reset.${run}.${n}@example.test`;
    addresses.push(email);
    return email;
  };
  /**
   * An address of the case's own (`nextIp`), so a per-address limit never adds up across cases.
   * Its counters are cleared first, so a key left by an earlier run cannot count here either.
   */
  const freshIp = async () => {
    const ip = nextIp();
    for (const key of ipLimitKeys(ip)) {
      ipKeys.add(key);
      await redis.del(key);
    }
    return ip;
  };
  const member = async (status = 'active', withPassword = true) => {
    const email = address();
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, locale,
                         deletion_scheduled_for)
      VALUES (${email}, 'Synthetic', ${status}::account_status_t, 10, 'fr',
              ${status === 'deletion_pending' ? sql`now() + interval '30 days'` : sql`NULL`})
      RETURNING id::text AS id`);
    if (withPassword) {
      await admin.db.execute(sql`
        INSERT INTO password_credentials (user_id, password_hash, must_change)
        VALUES (${row!.id}::uuid, '$argon2id$synthetic-old', true)`);
    }
    return { email, id: row!.id };
  };
  const resetsFor = async (email: string) => [
    ...(await admin.db.execute<{ user_id: string | null; completed: boolean; others: boolean }>(sql`
      SELECT r.user_id::text AS user_id, r.completed_at IS NOT NULL AS completed,
             r.signed_out_others AS others
        FROM password_resets r JOIN otp_challenges c ON c.id = r.otp_challenge_id
       WHERE c.destination_hash = decode(${destinationHash('email', email)}, 'hex')`)),
  ];
  const codeFor = (email: string) => sent.findLast((s) => s.to === email)?.code;
  const tokenFor = async (email: string) => {
    expect((await post('start', { email })).status).toBe(202);
    const res = await post('verify', { email, code: codeFor(email) });
    expect(res.status).toBe(200);
    return (await json(res)).reset_token as string;
  };

  beforeAll(async () => {
    database = createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    redis = new RedisClient(redisUrl!);
    const policies = createPolicyStore(postgresPolicySource(database));
    await policies.reload();
    rateLimits = { policies, limiter: createRedisRateLimiter(redis) };
    app = appWith();
  });

  afterAll(async () => {
    const hashes = addresses.map((email) => destinationHash('email', email));
    for (const hash of hashes) {
      await admin.db.execute(sql`
        DELETE FROM password_resets WHERE otp_challenge_id IN (
          SELECT id FROM otp_challenges WHERE destination_hash = decode(${hash}, 'hex'))`);
      await admin.db.execute(
        sql`DELETE FROM otp_challenges WHERE destination_hash = decode(${hash}, 'hex')`,
      );
      await admin.db.execute(
        sql`DELETE FROM account_lockouts WHERE subject_hash = decode(${hash}, 'hex')`,
      );
      for (const key of [
        otpCooldownKey(hash),
        `rl:otp.send.email:${hash}`,
        `rl:otp.verify.email:${hash}`,
        `lock:otp.verify.email:${hash}`,
      ]) {
        await redis.del(key);
      }
    }
    for (const key of ipKeys) await redis.del(key);
    await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`reset.${run}.%`}`);
    redis.close();
    await database.close();
    await admin.close();
  });

  test('start: a member who may reset gets a code in their language', async () => {
    const { email, id } = await member();
    const res = await post('start', { email: `  ${email.toUpperCase()} ` });
    expect(res.status).toBe(202);
    expect(Object.keys(await json(res)).sort()).toEqual(['expires_at', 'resend_at']);
    expect(sent.findLast((s) => s.to === email)).toMatchObject({ locale: 'fr' });
    expect(codeFor(email)).toMatch(/^\d{6}$/);
    expect(await resetsFor(email)).toEqual([{ user_id: id, completed: false, others: true }]);
  });

  test('P-0977: the outbox sender queues one N39 e-mail to the member, the code sealed; it verifies', async () => {
    const cipher = createFieldCipher(
      localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
    );
    const wired = appWith({ sender: outboxCodeEmailSender({ database, cipher }) });
    const { email, id } = await member();
    expect((await post('start', { email }, wired)).status).toBe(202);
    const rows = await admin.db.execute<{
      template: string;
      channel: string;
      kind: string;
      ref: string | null;
      locale: string;
      params: Record<string, unknown>;
      row: string;
    }>(sql`
      SELECT template_code AS template, channel::text AS channel, recipient_kind AS kind,
             recipient_ref_id::text AS ref, locale::text AS locale, params,
             to_jsonb(n)::text AS row
        FROM notifications n WHERE user_id = ${id}::uuid AND template_code = 'N39'`);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    // The member's own address (none in the row), in their language, bound to the challenge.
    expect([row.channel, row.kind, row.locale, Object.keys(row.params).sort()]).toEqual([
      'email',
      'member',
      'fr',
      ['code_enc', 'minutes'],
    ]);
    const [challenge] = await admin.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM otp_challenges
       WHERE destination_hash = decode(${destinationHash('email', email)}, 'hex')
       ORDER BY created_at DESC LIMIT 1`);
    expect(row.ref).toBe(challenge!.id);
    const code = new TextDecoder().decode(
      await cipher.decrypt(
        CODE_PARAM_COLUMN,
        row.ref!,
        Buffer.from(row.params.code_enc as string, 'base64'),
      ),
    );
    expect(code).toMatch(/^\d{6}$/);
    expect(row.row).not.toContain(code);
    expect(row.row).not.toContain(email);
    const res = await post('verify', { email, code }, wired);
    expect(res.status).toBe(200);
    expect(typeof (await json(res)).reset_token).toBe('string');
  });

  test('start: unknown, suspended, banned and deleted addresses get the same answer and no email', async () => {
    const unknown = address();
    const others = [unknown];
    for (const status of ['suspended', 'banned', 'deleted'])
      others.push((await member(status)).email);
    const before = sent.length;
    for (const email of others) {
      const res = await post('start', { email });
      expect(res.status).toBe(202);
      expect(Object.keys(await json(res)).sort()).toEqual(['expires_at', 'resend_at']);
      expect(await resetsFor(email)).toEqual([{ user_id: null, completed: false, others: true }]);
    }
    expect(sent.length).toBe(before);
    // A second start within the cool-down is refused alike for a member and for nobody.
    const known = (await member()).email;
    await post('start', { email: known });
    expect((await post('start', { email: known })).status).toBe(409);
    expect((await post('start', { email: unknown })).status).toBe(409);
  });

  test('rule 4: the same answer and comparable timing for an account and for nobody', async () => {
    // P-0625: one warm-up pair is not counted, and each round alternates which case goes first.
    // P-0737 (TRX-515): under a loaded run the two medians, taken apart, drifted 65 ms apart with
    // no leak, as load changed between samples. So each round's two requests run back to back and
    // the test compares the median of their per-round differences: load that moves both of a
    // pair alike cancels, while a path that skips work for nobody shows in every pair. More
    // rounds steady the median. The bound is unchanged.
    const rounds = 31;
    const differences: number[] = [];
    const all: number[] = [];
    const knownEmails: string[] = [];
    for (let i = 0; i <= rounds; i += 1) knownEmails.push((await member()).email);
    const timed = async (email: string) => {
      const t0 = performance.now();
      const res = await post('start', { email });
      const took = performance.now() - t0;
      expect(res.status).toBe(202);
      const body = await json(res);
      expect(new Date(body.expires_at as string).getTime()).toBeGreaterThan(Date.now());
      return took;
    };
    for (let i = 0; i <= rounds; i += 1) {
      const nobody = address();
      let knownMs: number;
      let unknownMs: number;
      if (i % 2 === 0) {
        knownMs = await timed(knownEmails[i]!);
        unknownMs = await timed(nobody);
      } else {
        unknownMs = await timed(nobody);
        knownMs = await timed(knownEmails[i]!);
      }
      if (i === 0) continue;
      differences.push(knownMs - unknownMs);
      all.push(knownMs, unknownMs);
    }
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
    // Both paths hash one code (Argon2id) and write the same rows; only the email is skipped.
    const typical = median(all);
    expect(Math.abs(median(differences))).toBeLessThan(Math.max(50, typical / 6));
  }, 60_000);

  test('P-1049: the start is capped per address (reset.start.ip, 10 an hour); another address goes on', async () => {
    const capped = appWith({}, true, undefined, true);
    // P-1361: both addresses from the run's counter, their counters cleared before the loop.
    const from = { 'cf-connecting-ip': await freshIp() };
    const other = { 'cf-connecting-ip': await freshIp() };
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      statuses.push((await post('start', { email: address() }, capped, from)).status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 202)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect((await post('start', { email: address() }, capped, other)).status).toBe(202);
  });

  test('P-1049: the start has one ceiling for every caller (reset.start.global); a third address is refused', async () => {
    // The seeded ceiling is 500 an hour; the same policy at 2, through the same routes.
    const policy = (key: string, scope: 'ip' | 'global', maxRequests: number) =>
      ({
        key,
        scope,
        maxRequests,
        windowSeconds: 3600,
        lockoutSeconds: null,
        algorithm: 'fixed_window',
        isActive: true,
      }) as const;
    const limits = [policy('reset.start.ip', 'ip', 100), policy('reset.start.global', 'global', 2)];
    const ceiling: RateLimits = {
      policies: {
        get: (key: string) => limits.find((p) => p.key === key),
        reload: () => Promise.resolve(),
        loaded: true,
      },
      limiter: createMemoryRateLimiter(),
    };
    const capped = appWith({}, true, undefined, ceiling);
    const statuses: number[] = [];
    for (const last of [21, 22, 23]) {
      const from = { 'cf-connecting-ip': `203.0.113.${last}` };
      statuses.push((await post('start', { email: address() }, capped, from)).status);
    }
    expect(statuses).toEqual([202, 202, 429]);
  });

  // P-1332 (TRX-1106): an address that is not one is stored as null, and the start goes on.
  test('P-1332: a malformed caller address starts a reset; the reset and its code keep no address', async () => {
    const { email, id } = await member();
    // Five parts: it passes a character filter, but it is not an address.
    const bad = { 'cf-connecting-ip': '198.51.100.7.1' };
    expect((await post('start', { email }, app, bad)).status).toBe(202);
    const [row] = await admin.db.execute<{ resets: number; reset_ips: number; code_ips: number }>(
      sql`SELECT count(*)::int AS resets, count(r.requested_ip)::int AS reset_ips,
                 count(c.ip)::int AS code_ips
            FROM password_resets r JOIN otp_challenges c ON c.id = r.otp_challenge_id
           WHERE r.user_id = ${id}::uuid`,
    );
    expect(row).toEqual({ resets: 1, reset_ips: 0, code_ips: 0 });
    // The code it sent still verifies.
    expect((await post('verify', { email, code: codeFor(email) }, app, bad)).status).toBe(200);
  });

  test('verify: a wrong code says so alike for an account and for nobody; a right one gives a token once', async () => {
    const { email } = await member();
    const nobody = address();
    await post('start', { email });
    await post('start', { email: nobody });
    for (const target of [email, nobody]) {
      const res = await post('verify', { email: target, code: '000000' });
      expect(res.status).toBe(422);
      expect((await json(res)).reason).toBe('code_wrong');
    }
    const right = await post('verify', { email, code: codeFor(email) });
    expect(right.status).toBe(200);
    expect(right.headers.get('cache-control')).toBe('no-store');
    const body = await json(right);
    expect(body.reset_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const life = new Date(body.reset_token_expires_at as string).getTime() - Date.now();
    expect(life).toBeGreaterThan(590_000);
    expect(life).toBeLessThanOrEqual(600_000);
    expect((await post('verify', { email, code: codeFor(email) })).status).toBe(410);
  });

  test('complete: every session ends first, the password is set, N19 queued, this device signed in', async () => {
    const { email, id } = await member('deletion_pending');
    const token = await tokenFor(email);
    // A breached password is refused and the token stays usable.
    const refused = await post('complete', { reset_token: token, new_password: BREACHED });
    expect(refused.status).toBe(422);
    expect(ended).not.toContain(id);
    const res = await post('complete', { reset_token: token, new_password: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await json(res)).toMatchObject({ token_type: 'Bearer', refresh_token: 'r'.repeat(43) });
    // Once before the password changes, and again after it commits, so a session opened with the
    // old password in between ends too; then this device is signed in.
    expect(endings.filter((e) => e.memberId === id)).toEqual([
      { memberId: id, oldPassword: true },
      { memberId: id, oldPassword: false },
    ]);
    expect(started.filter((m) => m === id)).toHaveLength(1);
    const [credential] = await database.db.execute<{ hash: string; must_change: boolean }>(sql`
      SELECT password_hash AS hash, must_change FROM password_credentials
       WHERE user_id = ${id}::uuid`);
    expect(credential!.hash).toStartWith('$argon2id$');
    expect(credential!.hash).not.toBe('$argon2id$synthetic-old');
    expect(credential!.must_change).toBe(false);
    expect(await resetsFor(email)).toEqual([{ user_id: id, completed: true, others: true }]);
    const [queued] = await admin.db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM notifications
       WHERE user_id = ${id}::uuid AND template_code = 'N19'`);
    expect(queued!.count).toBeGreaterThan(0);
    const [status] = await admin.db.execute<{ status: string }>(
      sql`SELECT status::text AS status FROM users WHERE id = ${id}::uuid`,
    );
    expect(status!.status).toBe('deletion_pending');
    // The token works once.
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD })).status,
    ).toBe(401);
    expect(
      (await post('complete', { reset_token: 'x'.repeat(43), new_password: NEW_PASSWORD })).status,
    ).toBe(401);
    expect(
      (await post('complete', { reset_token: 'short', new_password: NEW_PASSWORD })).status,
    ).toBe(401);
  });

  // P-0211 (rule 28, TRX-145; closes GAP-MOD03-80): in the web app's cookie mode the new
  // session's refresh token is set in the HttpOnly cookie and left out of the answer.
  test('complete: web mode sets the refresh cookie and answers no refresh token', async () => {
    const web: WebSessionOptions = {
      appEnv: 'staging',
      allowedOrigins: ['https://pay.example.test'],
    };
    const { email, id } = await member();
    const token = await tokenFor(email);
    const res = await post(
      'complete',
      { reset_token: token, new_password: NEW_PASSWORD },
      appWith({}, true, web),
      { 'x-client-mode': 'web' },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toStartWith(`__Host-mm_refresh=${'r'.repeat(43)};`);
    expect(res.headers.get('set-cookie')).toContain('HttpOnly');
    const body = await json(res);
    expect(body).toMatchObject({ token_type: 'Bearer' });
    expect(body).not.toHaveProperty('refresh_token');
    expect(started.filter((m) => m === id)).toHaveLength(1);
    expect(await resetsFor(email)).toEqual([{ user_id: id, completed: true, others: true }]);
  });

  test('complete: web mode without the cookie options is 503 and the token still works', async () => {
    const { email, id } = await member();
    const token = await tokenFor(email);
    const res = await post('complete', { reset_token: token, new_password: NEW_PASSWORD }, app, {
      'x-client-mode': 'web',
    });
    expect(res.status).toBe(503);
    expect(endings.filter((e) => e.memberId === id)).toEqual([]);
    expect(await resetsFor(email)).toEqual([{ user_id: id, completed: false, others: true }]);
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD })).status,
    ).toBe(200);
  });

  test('complete: a member suspended or banned since start is refused and nothing changes', async () => {
    for (const status of ['suspended', 'banned']) {
      const { email, id } = await member();
      const token = await tokenFor(email);
      await admin.db.execute(
        sql`UPDATE users SET status = ${status}::account_status_t WHERE id = ${id}::uuid`,
      );
      const res = await post('complete', { reset_token: token, new_password: NEW_PASSWORD });
      expect(res.status).toBe(401);
      expect((await json(res)).reason).toBe('unauthenticated');
      const [credential] = await database.db.execute<{ hash: string }>(sql`
        SELECT password_hash AS hash FROM password_credentials WHERE user_id = ${id}::uuid`);
      expect(credential!.hash).toBe('$argon2id$synthetic-old');
      expect(await resetsFor(email)).toEqual([{ user_id: id, completed: false, others: true }]);
      expect(started).not.toContain(id);
    }
  });

  test('verify: the right code for an address with no account gives no token', async () => {
    // No code is e-mailed to nobody, so the issued code is read at the OTP port.
    const core = coreOf();
    let code = '';
    const capturing = appWith({
      otp: {
        issue: async (input) => {
          const issued = await core.otp.issue(input);
          code = issued.code;
          return issued;
        },
        verify: (input) => core.otp.verify(input),
      },
    });
    const nobody = address();
    expect((await post('start', { email: nobody }, capturing)).status).toBe(202);
    expect(code).toMatch(/^[0-9]{6}$/);
    const res = await post('verify', { email: nobody, code }, capturing);
    expect(res.status).toBe(410);
    expect((await json(res)).reason).toBe('code_expired');
  });

  test('complete: a spent token is refused before any session is ended', async () => {
    const { email, id } = await member();
    const token = await tokenFor(email);
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD })).status,
    ).toBe(200);
    const ends = endings.filter((e) => e.memberId === id).length;
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD })).status,
    ).toBe(401);
    expect(endings.filter((e) => e.memberId === id)).toHaveLength(ends);
    expect(started.filter((m) => m === id)).toHaveLength(1);
  });

  test('store: a completed reset is never found for its code or completed again', async () => {
    const { email, id } = await member();
    const token = await tokenFor(email);
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD })).status,
    ).toBe(200);
    const [reset] = await admin.db.execute<{ id: string; challenge: string }>(sql`
      SELECT id::text AS id, otp_challenge_id::text AS challenge FROM password_resets
       WHERE user_id = ${id}::uuid`);
    const store = createResetStore(database);
    expect(await store.resetForChallenge(reset!.challenge)).toBeNull();
    expect(
      await store.complete({ resetId: reset!.id, userId: id }, '$argon2id$synthetic-again'),
    ).toBe(false);
    const [credential] = await database.db.execute<{ hash: string }>(sql`
      SELECT password_hash AS hash FROM password_credentials WHERE user_id = ${id}::uuid`);
    expect(credential!.hash).not.toBe('$argon2id$synthetic-again');
  });

  test('complete: a provider-only member gains a password', async () => {
    const { email, id } = await member('active', false);
    const token = await tokenFor(email);
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD })).status,
    ).toBe(200);
    const rows = await admin.db.execute(
      sql`SELECT 1 FROM password_credentials WHERE user_id = ${id}::uuid`,
    );
    expect(rows).toHaveLength(1);
  });

  test('complete: when sessions cannot be ended nothing changes and the token still works', async () => {
    const { email, id } = await member();
    const token = await tokenFor(email);
    failEnd = true;
    try {
      const res = await post('complete', { reset_token: token, new_password: NEW_PASSWORD });
      expect(res.status).toBe(500);
    } finally {
      failEnd = false;
    }
    const [credential] = await database.db.execute<{ hash: string }>(sql`
      SELECT password_hash AS hash FROM password_credentials WHERE user_id = ${id}::uuid`);
    expect(credential!.hash).toBe('$argon2id$synthetic-old');
    expect(await resetsFor(email)).toEqual([{ user_id: id, completed: false, others: true }]);
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD })).status,
    ).toBe(200);
  });

  // P-1022 (TRX-798): a reset token read or spend that times out refuses the reset (fail closed).
  for (const hang of ['get', 'send'] as const) {
    test(`complete: a reset token ${hang === 'get' ? 'read' : 'spend'} that times out refuses the reset and changes nothing`, async () => {
      const { email, id } = await member();
      const token = await tokenFor(email);
      const silent = () => new Promise<never>(() => {});
      const slow = {
        set: redis.set.bind(redis),
        get: hang === 'get' ? silent : redis.get.bind(redis),
        send: hang === 'send' ? silent : redis.send.bind(redis),
      } as Pick<RedisClient, 'set' | 'get' | 'send'>;
      const endedBefore = ended.length;
      const res = await post(
        'complete',
        { reset_token: token, new_password: NEW_PASSWORD },
        appWith({ tokens: createRedisResetTokens(slow, 20) }),
      );
      expect(res.status).toBe(500);
      // A read that times out stops before any session ends.
      if (hang === 'get') expect(ended.length).toBe(endedBefore);
      const [credential] = await database.db.execute<{ hash: string }>(sql`
        SELECT password_hash AS hash FROM password_credentials WHERE user_id = ${id}::uuid`);
      expect(credential!.hash).toBe('$argon2id$synthetic-old');
      expect((await resetsFor(email))[0]?.completed).toBe(false);
      // The token was never spent, so it still works once Redis answers.
      expect(
        (await post('complete', { reset_token: token, new_password: NEW_PASSWORD })).status,
      ).toBe(200);
    });
  }

  test('unwired: no code email or no session ports answer 503 for every address alike', async () => {
    const { email } = await member();
    const noSender = appWith({ sender: undefined });
    for (const target of [email, address()]) {
      expect((await post('start', { email: target }, noSender)).status).toBe(503);
    }
    const token = await tokenFor(email);
    const noSessions = appWith({ sessions: undefined });
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD }, noSessions))
        .status,
    ).toBe(503);
    const bare = appWith({}, false);
    expect((await post('start', { email }, bare)).status).toBe(503);
    expect((await post('verify', { email, code: '123456' }, bare)).status).toBe(503);
    expect(
      (await post('complete', { reset_token: token, new_password: NEW_PASSWORD }, bare)).status,
    ).toBe(503);
    expect((await post('start', { email: 'not-an-email' })).status).toBe(422);
    expect(
      (await post('complete', { reset_token: token, new_password: 'x', sign_out_others: false }))
        .status,
    ).toBe(422);
  });
});

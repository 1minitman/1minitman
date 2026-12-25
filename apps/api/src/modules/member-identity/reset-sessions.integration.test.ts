import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { generateKeyPairSync } from 'node:crypto';
import { sessionDenyKey } from '../../platform/auth/redis-session-deny-list';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { hashPassword, verifyPassword } from '../../platform/passwords';
import {
  createPolicyStore,
  createRedisRateLimiter,
  postgresPolicySource,
  type RateLimits,
} from '../../platform/rate-limit';
import type { CodeEmailSender } from './application/credential-ports';
import { createPasswordReset } from './application/password-reset';
import { destinationHash } from './domain/otp';
import { mountResetRoutes } from './http/reset-routes';
import { createCredentialCore } from './index';
import { localIntegrityVerifier, otpCooldownKey } from './infrastructure/credential-adapters';
import { createCredentialConfig } from './infrastructure/credential-store';
import { createRedisResetTokens, createResetStore } from './infrastructure/reset-store';
import { resetSessionPorts } from './infrastructure/reset-sessions';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from './infrastructure/token-access';
import { createSessionTokens, type SessionTokens } from './infrastructure/token-sessions';

// P-0998 (TRX-773): the password reset with its real session ports, the member token service on
// PostgreSQL and Redis, as the composition root now wires it. Before, the root wired none and R3
// answered 503 for every address. R1 → R2 → R3: the member's sessions end (deny list, then
// revoked `password_changed`), the new password is set and the old one no longer matches, and
// this device gets a session with `auth_method = reset`. The code e-mail is a recorder (the
// outbox sender is proven in `reset.integration.test.ts`). Rows and keys made here are removed.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10);
const OLD_PASSWORD = 'an old synthetic passphrase';
const NEW_PASSWORD = 'a fresh synthetic passphrase';

describe.skipIf(!ready)('password reset with the token service (P-0998)', () => {
  let database: Database;
  let admin: Database;
  let redis: RedisClient;
  let rateLimits: RateLimits;
  let tokens: SessionTokens;
  const sent: { to: string; code: string }[] = [];
  const addresses: string[] = [];
  const denied: string[] = [];

  const sender: CodeEmailSender = {
    send: (input) => {
      sent.push({ to: input.to, code: input.code });
      return Promise.resolve();
    },
  };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!;

  const appWith = (sessionTokens: SessionTokens) => {
    const core = createCredentialCore({
      database,
      redis,
      rateLimits,
      breach: { isBreached: () => Promise.resolve(false) },
      integrity: localIntegrityVerifier,
      logger: createLogger('error'),
    });
    const config = createCredentialConfig(database);
    const reset = createPasswordReset({
      otp: core.otp,
      store: createResetStore(database),
      tokens: createRedisResetTokens(redis),
      newPassword: core.newPassword,
      otpTtlMinutes: () => config.otpTtlMinutes(),
      sender,
      sessions: resetSessionPorts({ database, tokens: sessionTokens }),
    });
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountResetRoutes(v1, { reset });
    app.route('/', v1);
    return app;
  };
  let app: ReturnType<typeof appWith>;

  const post = (path: string, body: unknown, target = app) =>
    target.request(`/v1/auth/password/reset/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.8' },
      body: JSON.stringify(body),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

  let n = 0;
  /** An active member with a real old password and two signed-in devices. */
  const member = async () => {
    n += 1;
    const email = `reset-sessions.${run}.${n}@example.test`;
    addresses.push(email);
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, locale)
      VALUES (${email}, 'Synthetic', 'active', 10, 'en')
      RETURNING id::text AS id`);
    const id = row!.id;
    await admin.db.execute(sql`
      INSERT INTO password_credentials (user_id, password_hash, must_change)
      VALUES (${id}::uuid, ${await hashPassword(OLD_PASSWORD)}, false)`);
    // The first device holds a push token, so a reset must take it with the device's session.
    const [device] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform)
      VALUES (${id}::uuid, sha256(${`${run}.device.${n}`}::bytea), 'ios')
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO push_tokens (user_id, device_id, token, platform)
      VALUES (${id}::uuid, ${device!.id}::uuid, ${`ExponentPushToken[${run}x${n}]`}, 'ios')`);
    const devices = [];
    for (let i = 0; i < 2; i += 1) {
      devices.push(
        await withMemberTx(database, id, (tx) =>
          tokens.startSession(tx, {
            memberId: id,
            authMethod: 'password',
            clientKind: 'app',
            ...(i === 0 ? { deviceId: device!.id } : {}),
          }),
        ),
      );
    }
    return { email, id, devices };
  };
  const tokenFor = async (email: string) => {
    expect((await post('start', { email })).status).toBe(202);
    const code = sent.findLast((s) => s.to === email)?.code;
    const res = await post('verify', { email, code });
    expect(res.status).toBe(200);
    return (await json(res)).reset_token as string;
  };
  const sessionsOf = async (id: string) =>
    admin.db.execute<{ id: string; auth_method: string; revoke_reason: string | null }>(sql`
      SELECT id::text AS id, auth_method::text AS auth_method, revoke_reason::text AS revoke_reason
        FROM sessions WHERE user_id = ${id}::uuid ORDER BY created_at, id`);
  const pushTokensOf = async (id: string) => {
    const [row] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM push_tokens WHERE user_id = ${id}::uuid`);
    return row!.n;
  };
  const hashOf = async (id: string) => {
    // The member pool reads the hash, as `reset.integration.test.ts` does; the admin login cannot.
    const [row] = await database.db.execute<{ hash: string }>(sql`
      SELECT password_hash AS hash FROM password_credentials WHERE user_id = ${id}::uuid`);
    return row!.hash;
  };

  beforeAll(async () => {
    database = createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    redis = new RedisClient(redisUrl!);
    const policies = createPolicyStore(postgresPolicySource(database));
    await policies.reload();
    rateLimits = { policies, limiter: createRedisRateLimiter(redis) };
    tokens = createSessionTokens({
      database,
      redis,
      access: createAccessTokens(keys, accessTokenIssuer('local')),
      logger: createLogger('error'),
    });
    app = appWith(tokens);
  });

  afterAll(async () => {
    for (const email of addresses) {
      const hash = destinationHash('email', email);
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
    for (const id of denied) await redis.del(sessionDenyKey(id));
    await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`reset-sessions.${run}.%`}`);
    redis.close();
    await database.close();
    await admin.close();
  });

  test('R1 → R2 → R3: old sessions end, the new password is set, the old one fails, this device is signed in', async () => {
    const { email, id, devices } = await member();
    expect(await pushTokensOf(id)).toBe(1);
    const token = await tokenFor(email);
    const res = await post('complete', { reset_token: token, new_password: NEW_PASSWORD });
    expect(res.status).toBe(200);
    // The ended device's push token went with it (GAP-MOD03-87): an old, perhaps stolen, device
    // gets no more pushes; the reset's own session has no device and no token.
    expect(await pushTokensOf(id)).toBe(0);
    const body = await json(res);
    expect(body).toMatchObject({ token_type: 'Bearer' });
    expect(typeof body.access_token).toBe('string');
    expect(typeof body.refresh_token).toBe('string');

    // Both old sessions: revoked `password_changed`, on the deny list, their refresh refused.
    const rows = await sessionsOf(id);
    const old = devices.map((d) => d.sessionId);
    denied.push(...rows.map((row) => row.id));
    expect(rows.filter((row) => old.includes(row.id))).toEqual(
      old.map((sessionId) => ({
        id: sessionId,
        auth_method: 'password',
        revoke_reason: 'password_changed',
      })),
    );
    for (const sessionId of old) expect(await redis.exists(sessionDenyKey(sessionId))).toBe(true);
    for (const device of devices) {
      expect(await tokens.refresh(device.refreshToken)).toHaveProperty('refused');
    }
    // This device: one new live session opened by the reset; its refresh works.
    const opened = rows.filter((row) => !old.includes(row.id));
    expect(opened).toEqual([{ id: expect.any(String), auth_method: 'reset', revoke_reason: null }]);
    const [openedDevice] = await admin.db.execute<{ device_id: string | null }>(sql`
      SELECT device_id::text AS device_id FROM sessions WHERE id = ${opened[0]!.id}::uuid`);
    expect(openedDevice!.device_id).toBeNull();
    expect(await tokens.refresh(body.refresh_token as string)).toHaveProperty('accessToken');

    // The new password matches; the old one does not.
    const hash = await hashOf(id);
    expect(await verifyPassword(NEW_PASSWORD, hash)).toBe(true);
    expect(await verifyPassword(OLD_PASSWORD, hash)).toBe(false);
  });

  test('a deny list that cannot be written: 503, nothing changes, and the token still completes', async () => {
    const { email, id, devices } = await member();
    const token = await tokenFor(email);
    const before = await hashOf(id);
    const down = appWith({ ...tokens, deny: () => Promise.reject(new Error('redis down')) });
    const refused = await post(
      'complete',
      { reset_token: token, new_password: NEW_PASSWORD },
      down,
    );
    expect(refused.status).toBe(503);
    expect(await hashOf(id)).toBe(before);
    expect((await sessionsOf(id)).map((row) => row.revoke_reason)).toEqual([null, null]);
    expect(await pushTokensOf(id)).toBe(1);
    expect(await tokens.refresh(devices[0]!.refreshToken)).toHaveProperty('accessToken');

    const res = await post('complete', { reset_token: token, new_password: NEW_PASSWORD });
    expect(res.status).toBe(200);
    denied.push(...(await sessionsOf(id)).map((row) => row.id));
    expect(await verifyPassword(NEW_PASSWORD, await hashOf(id))).toBe(true);
  });
});

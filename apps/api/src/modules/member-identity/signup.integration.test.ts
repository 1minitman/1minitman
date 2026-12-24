import { createDatabase } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import {
  createPolicyStore,
  createRedisRateLimiter,
  postgresPolicySource,
  rateLimitKeys,
} from '../../platform/rate-limit';
import type { CodeEmailSender } from './application/credential-ports';
import { SIGNUP_DEVICE_POLICY } from './application/email-signup';
import { normaliseEmail } from './domain/email';
import { destinationHash } from './domain/otp';
import { localIntegrityVerifier, otpCooldownKey } from './infrastructure/credential-adapters';
import {
  postgresAbuseHitRecorder,
  postgresAbuseRuleSource,
  postgresAgeGate,
  postgresSignupAccounts,
} from './infrastructure/signup-store';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from './infrastructure/token-access';
import { createSessionTokens } from './infrastructure/token-sessions';
import { createEmailSignupModule } from './signup-module';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { CODE_PARAM_COLUMN, outboxCodeEmailSender } from './infrastructure/code-email-sender';

// MOD-03-API-03a on the local PostgreSQL and Redis (`pnpm services:up`, `pnpm db:migrate`). Every
// row and key is made unique per run and removed afterwards; seeded rows are only read.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Sign-up tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI');
}

const logger = createLogger('error');
const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 })
  : null;
// Set-up and clean-up only: the admin login bypasses row-level security.
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 })
  : null;
const redis = ready ? new RedisClient(redisUrl!) : null;
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const access = createAccessTokens(
  accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!,
  accessTokenIssuer('local'),
);

const emails = new Set<string>();
const ruleKeys = new Set<string>();
const deviceHashes = new Set<string>();
const redisKeys = new Set<string>();

let n = 0;
const address = (label: string) => {
  n += 1;
  const email = `signup.${label}.${run}.${n}@example.test`;
  emails.add(email);
  redisKeys.add(otpCooldownKey(destinationHash('email', email)));
  redisKeys.add(rateLimitKeys('otp.send.email', destinationHash('email', email)).counter);
  return email;
};
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const banDevice = async (db: NonNullable<typeof admin>, hash: string) => {
  await db.db.execute(sql`
    INSERT INTO risk_devices (fingerprint_hash, banned_at, ban_reason)
    VALUES (${Buffer.from(hash, 'hex')}, now(), 'Synthetic test ban')
    ON CONFLICT (fingerprint_hash) DO UPDATE SET banned_at = now()`);
  return () =>
    db.db.execute(
      sql`DELETE FROM risk_devices WHERE fingerprint_hash = ${Buffer.from(hash, 'hex')}`,
    );
};
const device = (label: string) => {
  const id = `install-${run}-${label}`;
  deviceHashes.add(sha(id));
  redisKeys.add(rateLimitKeys(SIGNUP_DEVICE_POLICY, sha(id)).counter);
  return { id, hash: sha(id) };
};

afterAll(async () => {
  if (ready) {
    const list = [...emails];
    for (const email of list) {
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin!.db.execute(sql`DELETE FROM users WHERE email = ${email}`),
        adminUrl,
      );
      await admin!.db.execute(
        sql`DELETE FROM otp_challenges WHERE destination_hash = ${Buffer.from(destinationHash('email', email), 'hex')}`,
      );
    }
    for (const key of ruleKeys)
      await admin!.db.execute(sql`DELETE FROM abuse_rules WHERE key = ${key}`);
    for (const hash of deviceHashes) {
      await admin!.db.execute(
        sql`DELETE FROM age_gate_blocks WHERE device_hash = ${Buffer.from(hash, 'hex')}`,
      );
    }
    for (const key of redisKeys) await redis!.del(key);
  }
  redis?.close();
  await Promise.all([database?.close(), admin?.close()]);
});

const newRule = async (overrides: { locales?: string; active?: boolean; pattern?: string }) => {
  const key = `test.signup.${run}.${ruleKeys.size + 1}`;
  ruleKeys.add(key);
  const [row] = await admin!.db.execute<{ id: string }>(sql`
    INSERT INTO abuse_rules (key, name, kind, pattern, applies_to, action, is_active, locales)
    VALUES (${key}, 'Test rule', 'keyword', ${overrides.pattern ?? `blocked${run}`}, '{email}',
            'block_inline', ${overrides.active ?? true}, ${overrides.locales ?? '{}'}::app_locale[])
    RETURNING id::text AS id`);
  return { id: row!.id, key };
};

describe.skipIf(!ready)('email sign-up on PostgreSQL and Redis (MOD-03-API-03a)', () => {
  test('rules come by surface, language and state; hits are stored without the text', async () => {
    const all = await newRule({});
    const french = await newRule({ locales: '{fr}' });
    const off = await newRule({ active: false });
    const source = postgresAbuseRuleSource(database!);
    const english = (await source.activeRules('email', 'en')).map((r) => r.key);
    expect(english).toContain(all.key);
    expect(english).not.toContain(french.key);
    expect(english).not.toContain(off.key);
    expect((await source.activeRules('email', 'fr')).map((r) => r.key)).toContain(french.key);
    expect((await source.activeRules('nickname', 'en')).map((r) => r.key)).not.toContain(all.key);

    await postgresAbuseHitRecorder(database!).record({
      matches: [{ ruleId: all.id, key: all.key, action: 'block_inline' }],
      surface: 'email',
      userId: null,
      subjectRef: null,
    });
    const hits = await admin!.db.execute<{ surface: string; action: string; user: string | null }>(
      sql`SELECT surface, action_taken::text AS action, user_id::text AS user
            FROM abuse_rule_hits WHERE rule_id = ${all.id}::uuid`,
    );
    expect([...hits]).toEqual([{ surface: 'email', action: 'block_inline', user: null }]);
  });

  test('the age gate holds a device until blocked_until', async () => {
    const blocked = device('age');
    const lapsed = device('lapsed');
    await admin!.db.execute(sql`
      INSERT INTO age_gate_blocks (device_hash, blocked_until) VALUES
        (${Buffer.from(blocked.hash, 'hex')}, now() + interval '30 days'),
        (${Buffer.from(lapsed.hash, 'hex')}, now() - interval '1 minute')`);
    const gate = postgresAgeGate(database!);
    expect(await gate.isBlocked(blocked.hash)).toBe(true);
    expect(await gate.isBlocked(lapsed.hash)).toBe(false);
    expect(await gate.isBlocked(device('never').hash)).toBe(false);
  });

  const sessions = () => createSessionTokens({ database: database!, redis: redis!, access });
  const openInput = (email: string, deviceHash: string) => ({
    email,
    locale: 'fr' as const,
    deviceHash,
    platform: 'android' as const,
    verdict: 'meets_device' as const,
    ip: '192.0.2.10',
    clientKind: 'app' as const,
  });

  const account = async (email: string) => {
    const [row] = await admin!.db.execute<{
      id: string;
      status: string;
      step: number;
      verified: boolean;
      first_name: string | null;
      path: string;
      locale: string;
    }>(sql`
      SELECT id::text AS id, status::text AS status, onboarding_step AS step,
             email_verified_at IS NOT NULL AS verified, first_name, signup_path::text AS path,
             locale::text AS locale
        FROM users WHERE email = ${email} AND deleted_at IS NULL`);
    return row;
  };

  test("TRX-182: the device's model, system version and city are kept on the new device", async () => {
    const email = address('details');
    const phone = device('details');
    const result = await postgresSignupAccounts(database!, sessions()).open({
      ...openInput(email, phone.hash),
      details: { model: 'Tecno Spark 10', osVersion: 'Android 13', city: 'Abuja' },
    });
    expect(result.outcome).toBe('onboarding');
    const [row] = await admin!.db.execute<{ model: string; os: string; city: string }>(sql`
      SELECT d.model, d.os_version AS os, d.last_city AS city
        FROM devices d JOIN users u ON u.id = d.user_id WHERE u.email = ${email}`);
    expect(row).toEqual({ model: 'Tecno Spark 10', os: 'Android 13', city: 'Abuja' });
  });

  test('a new address becomes an onboarding account at step 3 with a device and a session', async () => {
    const email = address('new');
    const phone = device('new');
    const result = await postgresSignupAccounts(database!, sessions()).open(
      openInput(email, phone.hash),
    );
    expect(result.outcome).toBe('onboarding');
    if (result.outcome !== 'onboarding') return;
    expect(result.onboardingStep).toBe(3);
    const created = await account(email);
    expect(created).toMatchObject({
      status: 'onboarding',
      step: 3,
      verified: true,
      first_name: null,
      path: 'email',
      locale: 'fr',
    });
    const [row] = await admin!.db.execute<{
      method: string;
      platform: string;
      verdict: string;
      same_device: boolean;
    }>(sql`
      SELECT s.auth_method AS method, d.platform::text AS platform,
             d.integrity_verdict AS verdict, s.device_id = d.id AS same_device
        FROM sessions s JOIN devices d ON d.user_id = s.user_id
       WHERE s.user_id = ${created!.id}::uuid`);
    expect(row).toEqual({
      method: 'password',
      platform: 'android',
      verdict: 'meets_device',
      same_device: true,
    });
    expect(result.tokens.refreshToken.length).toBeGreaterThan(20);
  });

  test('an unfinished account resumes at its step on the same device row', async () => {
    const email = address('resume');
    const phone = device('resume');
    const accounts = postgresSignupAccounts(database!, sessions());
    await accounts.open(openInput(email, phone.hash));
    const { id } = (await account(email))!;
    await admin!.db.execute(
      sql`UPDATE users SET first_name = 'Ada', onboarding_step = 6 WHERE id = ${id}::uuid`,
    );
    const again = await accounts.open(openInput(email, phone.hash));
    expect(again).toMatchObject({ outcome: 'onboarding', onboardingStep: 6 });
    const [counts] = await admin!.db.execute<{ devices: number; sessions: number }>(sql`
      SELECT (SELECT count(*)::int FROM devices WHERE user_id = ${id}::uuid) AS devices,
             (SELECT count(*)::int FROM sessions WHERE user_id = ${id}::uuid) AS sessions`);
    expect(counts).toEqual({ devices: 1, sessions: 2 });
  });

  test('an account past onboarding answers account_exists and nothing is written', async () => {
    const email = address('member');
    const accounts = postgresSignupAccounts(database!, sessions());
    await accounts.open(openInput(email, device('member').hash));
    const { id } = (await account(email))!;
    await admin!.db.execute(sql`
      UPDATE users SET first_name = 'Ada', status = 'active', onboarding_step = 10,
                       onboarding_completed_at = now() WHERE id = ${id}::uuid`);
    expect(await accounts.open(openInput(email, device('other').hash))).toEqual({
      outcome: 'account_exists',
    });
    const [counts] = await admin!.db.execute<{ devices: number; sessions: number }>(sql`
      SELECT (SELECT count(*)::int FROM devices WHERE user_id = ${id}::uuid) AS devices,
             (SELECT count(*)::int FROM sessions WHERE user_id = ${id}::uuid) AS sessions`);
    expect(counts).toEqual({ devices: 1, sessions: 1 });
  });

  test('two verifies racing on one new address end in one account', async () => {
    const email = address('race');
    const accounts = postgresSignupAccounts(database!, sessions());
    const results = await Promise.all([
      accounts.open(openInput(email, device('race-a').hash)),
      accounts.open(openInput(email, device('race-b').hash)),
    ]);
    expect(results.map((r) => r.outcome)).toEqual(['onboarding', 'onboarding']);
    const [count] = await admin!.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM users WHERE email = ${email}`,
    );
    expect(count!.n).toBe(1);
  });

  test('API gate: eight parallel sign-ups on one address, however it is spelled, make one account', async () => {
    const email = address('parallel');
    const accounts = postgresSignupAccounts(database!, sessions());
    // Rule 2: verify passes the address through normaliseEmail before the store sees it.
    const spellings = [email, email.toUpperCase(), ` ${email} `, email.replace('signup', 'SignUp')];
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        accounts.open(openInput(normaliseEmail(spellings[i % 4]!), device(`par-${i}`).hash)),
      ),
    );
    expect(results.map((r) => r.outcome)).toEqual(Array.from({ length: 8 }, () => 'onboarding'));
    const [count] = await admin!.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM users WHERE lower(email) = ${email}`);
    expect(count!.n).toBe(1);
  });

  test('P-0864 (GAP-MOD09-68): a device banned in A17 is refused at sign-up start and verify as device_unavailable; no code is sent', async () => {
    const policies = createPolicyStore(postgresPolicySource(database!), logger);
    await policies.reload();
    const sent: Parameters<CodeEmailSender['send']>[0][] = [];
    const signup = createEmailSignupModule({
      database: database!,
      redis: redis!,
      rateLimits: { policies, limiter: createRedisRateLimiter(redis!) },
      flags: { isOn: () => Promise.resolve(true) },
      integrity: localIntegrityVerifier,
      sessions: sessions(),
      sender: { send: (input) => Promise.resolve(void sent.push(input)) },
      logger,
    });
    const phone = device('banned');
    const unban = await banDevice(admin!, phone.hash);
    try {
      const input = {
        email: address('banned'),
        deviceId: phone.id,
        integrityToken: 'local:meets_strong',
        locale: 'en' as const,
        platform: 'ios' as const,
        ip: '192.0.2.21',
      };
      await expect(signup.start(input)).rejects.toMatchObject({ code: 'device_unavailable' });
      await expect(
        signup.verify({ ...input, clientKind: 'app', code: '123456' }),
      ).rejects.toMatchObject({ code: 'device_unavailable' });
      expect(sent).toEqual([]);
    } finally {
      await unban();
    }
  });

  test('P-0977: the outbox sender queues one sealed N39 e-mail; its code verifies', async () => {
    const policies = createPolicyStore(postgresPolicySource(database!), logger);
    await policies.reload();
    const cipher = createFieldCipher(
      localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
    );
    const signup = createEmailSignupModule({
      database: database!,
      redis: redis!,
      rateLimits: { policies, limiter: createRedisRateLimiter(redis!) },
      flags: { isOn: () => Promise.resolve(true) },
      integrity: localIntegrityVerifier,
      sessions: sessions(),
      sender: outboxCodeEmailSender({ database: database!, cipher }),
      logger,
    });
    const email = address('outbox');
    const phone = device('outbox');
    const request = {
      deviceId: phone.id,
      integrityToken: 'local:meets_strong',
      locale: 'fr' as const,
      platform: 'ios' as const,
      ip: '192.0.2.21',
    };
    await signup.start({ ...request, email });
    const hash = createHash('sha256').update(email).digest();
    const rows = await admin!.db.execute<{
      id: string;
      template: string;
      channel: string;
      kind: string;
      user_id: string | null;
      ref: string | null;
      locale: string;
      params: Record<string, unknown>;
      row: string;
    }>(sql`
      SELECT id::text AS id, template_code AS template, channel::text AS channel,
             recipient_kind AS kind, user_id::text AS user_id, recipient_ref_id::text AS ref,
             locale::text AS locale, params, to_jsonb(n)::text AS row
        FROM notifications n WHERE recipient_hash = ${hash}`);
    try {
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      // An address with no account: a sign-up row, e-mail only, bound to the code's challenge.
      expect({
        ...row,
        params: Object.keys(row.params).sort(),
        row: undefined,
        id: undefined,
        ref: undefined,
      }).toEqual({
        template: 'N39',
        channel: 'email',
        kind: 'signup',
        user_id: null,
        locale: 'fr',
        params: ['code_enc', 'minutes'],
        row: undefined,
        id: undefined,
        ref: undefined,
      });
      expect(row.params.minutes).toBeGreaterThanOrEqual(1);
      expect(row.ref).not.toBeNull();
      // The code opens with the field key, bound to the challenge; it is nowhere in clear.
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
      const verified = await signup.verify({ ...request, clientKind: 'app', email, code });
      expect(verified).toMatchObject({ outcome: 'onboarding' });
    } finally {
      await admin!.db.execute(sql`DELETE FROM notifications WHERE recipient_hash = ${hash}`);
    }
  });

  test('start then verify, end to end, with the code from the sender', async () => {
    const policies = createPolicyStore(postgresPolicySource(database!), logger);
    await policies.reload();
    const sent: Parameters<CodeEmailSender['send']>[0][] = [];
    const signup = createEmailSignupModule({
      database: database!,
      redis: redis!,
      rateLimits: { policies, limiter: createRedisRateLimiter(redis!) },
      flags: { isOn: () => Promise.resolve(true) },
      integrity: localIntegrityVerifier,
      sessions: sessions(),
      sender: { send: (input) => Promise.resolve(void sent.push(input)) },
      logger,
    });
    const email = address('flow');
    const phone = device('flow');
    const started = await signup.start({
      email: email.toUpperCase(),
      deviceId: phone.id,
      integrityToken: 'local:meets_strong',
      locale: 'en',
      platform: 'ios',
      ip: '192.0.2.20',
    });
    expect(started.resendAt.getTime()).toBeGreaterThan(Date.now());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.code).toMatch(/^\d{6}$/);

    const wrong = sent[0]!.code === '000000' ? '111111' : '000000';
    const refused = await signup
      .verify({
        clientKind: 'app',
        email,
        code: wrong,
        deviceId: phone.id,
        integrityToken: null,
        locale: 'en',
        platform: 'ios',
        ip: '192.0.2.20',
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProblemError);
    expect((refused as ProblemError).code).toBe('code_wrong');
    redisKeys.add(rateLimitKeys('otp.verify.email', destinationHash('email', email)).counter);

    const verified = await signup.verify({
      clientKind: 'app',
      email,
      code: sent[0]!.code,
      deviceId: phone.id,
      integrityToken: 'local:meets_basic',
      locale: 'en',
      platform: 'ios',
      ip: '192.0.2.20',
    });
    expect(verified).toMatchObject({ outcome: 'onboarding', onboardingStep: 3 });
    expect(await account(email)).toMatchObject({ status: 'onboarding', locale: 'en' });

    // The code is used once.
    const reused = await signup
      .verify({
        clientKind: 'app',
        email,
        code: sent[0]!.code,
        deviceId: phone.id,
        integrityToken: null,
        locale: 'en',
        platform: 'ios',
        ip: '192.0.2.20',
      })
      .catch((error: unknown) => error);
    expect((reused as ProblemError).code).toBe('code_expired');
  });
});

import { createDatabase, type Database } from '@1minitman/db';
import { accountLockouts, otpChallenges } from '@1minitman/db/schema';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, inArray, sql } from 'drizzle-orm';
import { createLogger } from '../../platform/logger';
import {
  createPolicyStore,
  createRedisRateLimiter,
  postgresPolicySource,
  type RateLimits,
} from '../../platform/rate-limit';
import { ProblemError } from '../../platform/errors';
import { accountSubject } from './application/lockout-service';
import { destinationHash, type OtpPurpose } from './domain/otp';
import { createCredentialCore } from './index';
import {
  createRedisResendCooldown,
  argon2CodeHasher,
  createRedisWrongPasswordThrottle,
  localIntegrityVerifier,
  otpCooldownKey,
} from './infrastructure/credential-adapters';
import {
  countryOfNumber,
  createCredentialConfig,
  createCredentialStore,
} from './infrastructure/credential-store';

// Integration: needs the local PostgreSQL and Redis (`pnpm services:up`, `pnpm db:migrate`).
// Every row and key uses a destination made unique per run and is deleted afterwards; the seeded
// remote_config and rate_limit_policies rows are only read.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl && ownerUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'Credential-core tests need DATABASE_URL, ADMIN_DATABASE_URL, DATABASE_MIGRATION_URL and REDIS_URL in CI',
  );
}

const logger = createLogger('error');
const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
// Clean-up only: the admin login bypasses row-level security.
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 })
  : null;
// Only the owner removes a config key (migration 0095); the test does it in a rolled-back
// transaction and then reads as the member API.
const owner = ready
  ? createDatabase({ url: ownerUrl!, surface: 'admin', appEnv: 'local', max: 1 })
  : null;
const redis = ready ? new RedisClient(redisUrl!) : null;
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

/** Hashes whose rows and keys are removed after the run. */
const destinations = new Set<string>();
const redisKeys = new Set<string>();
const track = (hash: string) => {
  destinations.add(hash);
  redisKeys.add(otpCooldownKey(hash));
  return hash;
};
const bytes = (hex: string) => Buffer.from(hex, 'hex');

afterAll(async () => {
  if (ready) {
    const hashes = [...destinations].map(bytes);
    if (hashes.length > 0) {
      await admin!.db.delete(otpChallenges).where(inArray(otpChallenges.destinationHash, hashes));
      await admin!.db.delete(accountLockouts).where(inArray(accountLockouts.subjectHash, hashes));
    }
    for (const key of redisKeys) await redis!.del(key);
  }
  redis?.close();
  await Promise.all([database?.close(), admin?.close(), owner?.close()]);
});

const newChallenge = (
  hash: string,
  overrides: { maxAttempts?: number; ttlMinutes?: number; phone?: string | null } = {},
) => ({
  purpose: 'phone_verify' as const,
  channel: 'sms' as const,
  userId: null,
  destinationHash: hash,
  destinationHint: '•••• 0000',
  newEmail: null,
  codeHash: '$argon2id$synthetic',
  ttlMinutes: overrides.ttlMinutes ?? 10,
  maxAttempts: overrides.maxAttempts ?? 3,
  deviceId: null,
  ip: '192.0.2.10',
  phone: overrides.phone ?? null,
});

describe.skipIf(!ready)('credential store on PostgreSQL (MOD-03-API-01)', () => {
  const store = ready ? createCredentialStore(database!) : null!;

  test('rule 6: the table refuses a code that lives longer than ten minutes', async () => {
    const hash = track(destinationHash('email', `ttl.${run}@example.test`));
    const insert = (minutes: number) =>
      admin!.db.execute(sql`
        INSERT INTO otp_challenges (purpose, channel, destination_hash, code_hash, expires_at, max_attempts)
        VALUES ('reauth', 'email', ${bytes(hash)}, 'synthetic', now() + make_interval(mins => ${minutes}), 5)`);
    const codeOf = (error: unknown) =>
      (error as { cause?: { code?: string }; code?: string }).cause?.code ??
      (error as { code?: string }).code;
    let refused: unknown;
    await insert(11).catch((error: unknown) => {
      refused = error;
    });
    expect(codeOf(refused)).toBe('23514');
    await insert(10);
  });

  test('a created challenge is found by its hex hash and purpose, and not by another purpose', async () => {
    const hash = track(destinationHash('sms', `+2340000${run.slice(0, 6)}1`));
    const created = await store.createChallenge(newChallenge(hash));
    expect(created).toMatchObject({
      purpose: 'phone_verify',
      channel: 'sms',
      userId: null,
      destinationHash: hash,
      attempts: 0,
      maxAttempts: 3,
      sends: 1,
      lockedUntil: null,
      consumedAt: null,
    });
    expect(created.expiresAt.getTime() - created.createdAt.getTime()).toBe(600_000);
    expect((await store.liveChallenge(hash, 'phone_verify'))?.id).toBe(created.id);
    expect(await store.liveChallenge(hash, 'phone_sign_in')).toBeNull();
    // A ttl above ten minutes is held to the table's ten.
    const capped = await store.createChallenge({
      ...newChallenge(hash, { ttlMinutes: 30 }),
      purpose: 'reauth',
    });
    expect(capped.expiresAt.getTime() - capped.createdAt.getTime()).toBe(600_000);
    // The newest unconsumed one wins.
    const newer = await store.createChallenge(newChallenge(hash, { ttlMinutes: 5 }));
    expect(newer.expiresAt.getTime() - newer.createdAt.getTime()).toBe(300_000);
    expect((await store.liveChallenge(hash, 'phone_verify'))?.id).toBe(newer.id);
  });

  test('GAP-MOD18-12: a phone code records its country from the dial code; shared or none is null; the number is not stored', async () => {
    const countryOf = async (id: string) => {
      const [row] = await admin!.db.execute<{ country: string | null; delivered: boolean }>(sql`
        SELECT country::text AS country,
               (delivered_at IS NULL AND delivery_failed_at IS NULL) AS delivered
          FROM otp_challenges WHERE id = ${id}::uuid`);
      return row!;
    };
    const number = `+2348${run.slice(0, 6)}0001`;
    const ng = await store.createChallenge(
      newChallenge(track(destinationHash('sms', number)), { phone: number }),
    );
    expect(await countryOf(ng.id)).toEqual({ country: 'NG', delivered: true });
    // A dial code several countries share names none of them.
    const [shared] = await admin!.db.execute<{ dial_code: string }>(sql`
      SELECT dial_code FROM countries GROUP BY dial_code HAVING count(*) > 1 ORDER BY 1 LIMIT 1`);
    const sharedNumber = `${shared!.dial_code}55501${run.slice(0, 4)}`;
    const both = await store.createChallenge(
      newChallenge(track(destinationHash('sms', sharedNumber)), { phone: sharedNumber }),
    );
    expect((await countryOf(both.id)).country).toBeNull();
    // An e-mail code has no country.
    const mail = await store.createChallenge({
      ...newChallenge(track(destinationHash('email', `otp.${run}@example.test`))),
      channel: 'email',
      purpose: 'reauth',
    });
    expect((await countryOf(mail.id)).country).toBeNull();
    // Only the hash and the hint hold the number.
    const [stored] = await owner!.db.execute<{ found: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM otp_challenges WHERE id = ${ng.id}::uuid
                        AND row_to_json(otp_challenges)::text LIKE ${`%${number}%`}) AS found`);
    expect(stored!.found).toBe(false);
  });

  test('GAP-MOD18-12: the longest dial code a number starts with decides its country', async () => {
    // Two made-up countries whose codes nest (+997 and +9971), in a transaction rolled back.
    class Rollback extends Error {}
    let seen: Record<string, string | null> = {};
    try {
      await owner!.db.transaction(async (tx) => {
        await tx.execute(sql`
          INSERT INTO countries (iso2, name_key, dial_code)
          VALUES ('QU', 'country.qu', '+997'), ('QV', 'country.qv', '+9971')`);
        const of = async (phone: string) => {
          const [row] = await tx.execute<{ country: string | null }>(
            sql`SELECT ${countryOfNumber(phone)} AS country`,
          );
          return row!.country;
        };
        seen = { long: await of('+997155501234'), short: await of('+997255501234') };
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(seen).toEqual({ long: 'QV', short: 'QU' });
  });

  test('a resend adds a send and never moves expiry past created_at + 10 minutes', async () => {
    const hash = track(destinationHash('sms', `+2340000${run.slice(0, 6)}2`));
    const created = await store.createChallenge(newChallenge(hash, { ttlMinutes: 3 }));
    // Five minutes old: a fresh ten-minute code would outlive the challenge.
    await admin!.db
      .update(otpChallenges)
      .set({
        createdAt: sql`${otpChallenges.createdAt} - interval '5 minutes'`,
        expiresAt: sql`${otpChallenges.expiresAt} - interval '5 minutes'`,
        lastSentAt: sql`${otpChallenges.lastSentAt} - interval '5 minutes'`,
      })
      .where(eq(otpChallenges.id, created.id));
    const resent = await store.resend(created.id, '$argon2id$second', 10);
    expect(resent).toMatchObject({ sends: 2, codeHash: '$argon2id$second' });
    expect(resent.lastSentAt.getTime()).toBeGreaterThan(resent.createdAt.getTime());
    expect(resent.expiresAt.getTime()).toBe(resent.createdAt.getTime() + 600_000);
    const short = await store.resend(created.id, '$argon2id$third', 1);
    expect(short.sends).toBe(3);
    expect(short.expiresAt.getTime()).toBeLessThan(short.createdAt.getTime() + 600_000);
    expect(short.expiresAt.getTime()).toBeGreaterThan(short.lastSentAt.getTime());
  });

  test('tries are claimed up to max_attempts and no further; a lock and a consume are written once', async () => {
    const hash = track(destinationHash('sms', `+2340000${run.slice(0, 6)}3`));
    const created = await store.createChallenge(newChallenge(hash, { maxAttempts: 2 }));
    expect(await store.claimTry(created.id)).toBe(1);
    expect(await store.claimTry(created.id)).toBe(2);
    expect(await store.claimTry(created.id)).toBeNull();
    expect(await store.claimTry(crypto.randomUUID())).toBeNull();
    // P-1446: claims made at once each get their own number, and never more than max_attempts.
    // Its own destination, so the live challenge of `hash` stays the one locked below.
    const other = track(destinationHash('sms', `+2340000${run.slice(0, 6)}9`));
    const parallel = await store.createChallenge(newChallenge(other, { maxAttempts: 3 }));
    const claims = await Promise.all(Array.from({ length: 8 }, () => store.claimTry(parallel.id)));
    expect(claims.filter((n) => n !== null).sort()).toEqual([1, 2, 3]);

    const until = new Date(Date.now() + 1_800_000);
    await store.lockChallenge(created.id, until);
    expect((await store.liveChallenge(hash, 'phone_verify'))?.lockedUntil?.getTime()).toBe(
      until.getTime(),
    );

    expect(await store.consume(created.id)).toBe(true);
    expect(await store.consume(created.id)).toBe(false);
    expect(await store.liveChallenge(hash, 'phone_verify')).toBeNull();
  });

  test('two verifies racing: only one consume wins', async () => {
    const hash = track(destinationHash('sms', `+2340000${run.slice(0, 6)}4`));
    const created = await store.createChallenge(newChallenge(hash));
    const results = await Promise.all([store.consume(created.id), store.consume(created.id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test('a lockout is written to account_lockouts with the subject as bytes', async () => {
    const hash = track(accountSubject(`lockout-${run}@example.test`));
    const lockedUntil = new Date(Date.now() + 900_000);
    await store.recordLockout({
      subjectKind: 'account',
      subjectHash: hash,
      userId: null,
      reason: 'wrong_password',
      lockedUntil,
    });
    const rows = await admin!.db
      .select()
      .from(accountLockouts)
      .where(eq(accountLockouts.subjectHash, bytes(hash)));
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0]!.subjectHash).toString('hex')).toBe(hash);
    expect(rows[0]).toMatchObject({
      subjectKind: 'account',
      reason: 'wrong_password',
      userId: null,
      clearedAt: null,
    });
    expect(rows[0]!.lockedUntil.getTime()).toBe(lockedUntil.getTime());
  });
});

describe.skipIf(!ready)('credential config from remote_config', () => {
  test('reads the seeded values', async () => {
    const config = createCredentialConfig(database!);
    expect(await config.passwordMinLength()).toBe(8);
    expect(await config.otpTtlMinutes()).toBe(10);
    expect(await config.otpResendSeconds()).toBe(60);
  });

  test('a missing value is 503, inside a rolled-back transaction', async () => {
    const rollback = new Error('rollback');
    let problem: unknown;
    await owner!.db
      .transaction(async (tx) => {
        await tx.execute(sql`DELETE FROM remote_config WHERE key = 'otp.resend_seconds'`);
        await tx.execute(sql`SET LOCAL ROLE app_api`);
        const config = createCredentialConfig({ ...owner!, db: tx } as unknown as Database);
        problem = await config.otpResendSeconds().catch((error: unknown) => error);
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    expect(problem).toBeInstanceOf(ProblemError);
    expect((problem as ProblemError).code).toBe('dependency_unavailable');
    expect(await createCredentialConfig(database!).otpResendSeconds()).toBe(60);
  });
});

describe.skipIf(!ready)('resend cool-down in Redis', () => {
  test('starts once, then reports the seconds left on otp:cooldown:<hash>', async () => {
    const hash = track(destinationHash('email', `cooldown-${run}@example.test`));
    const cooldown = createRedisResendCooldown(redis!);
    expect(await cooldown.start(hash, 60)).toEqual({ started: true });
    const second = await cooldown.start(hash, 60);
    expect(second.started).toBe(false);
    if (!second.started) {
      expect(second.remainingSeconds).toBeGreaterThan(55);
      expect(second.remainingSeconds).toBeLessThanOrEqual(60);
    }
    expect(await redis!.get(`otp:cooldown:${hash}`)).toBe('1');
    const ttl = await redis!.ttl(`otp:cooldown:${hash}`);
    expect(ttl).toBeGreaterThan(55);
    expect(ttl).toBeLessThanOrEqual(60);
  });
});

describe.skipIf(!ready)('the held-answer slot in Redis (P-1050)', () => {
  test('one slot per account until released or expired; a mark lives for its seconds', async () => {
    const account = accountSubject(`slot-${run}@example.test`);
    const pair = `${account}-pair`;
    redisKeys.add(`login:slot:${account}`);
    redisKeys.add(`login:past:${pair}`);
    const throttle = createRedisWrongPasswordThrottle(redis!);
    expect(await throttle.held(account)).toBe(false);
    const slot = await throttle.take(account, 3000);
    expect(slot.kind).toBe('taken');
    expect((await throttle.take(account, 3000)).kind).toBe('busy');
    expect(await throttle.held(account)).toBe(true);
    const ttl = await redis!.pttl(`login:slot:${account}`);
    expect(ttl).toBeGreaterThan(2000);
    expect(ttl).toBeLessThanOrEqual(3000);
    // Another request's token never frees the slot (review of #1023: a sleep that overran the TTL
    // while the slot was retaken releases nothing).
    await throttle.release(account, 'not-this-slot');
    expect(await throttle.held(account)).toBe(true);
    await throttle.release(account, slot.kind === 'taken' ? slot.token : '');
    expect(await throttle.held(account)).toBe(false);
    expect(await throttle.marked(pair)).toBe(false);
    await throttle.mark(pair, 900);
    expect(await throttle.marked(pair)).toBe(true);
    const markTtl = await redis!.ttl(`login:past:${pair}`);
    expect(markTtl).toBeGreaterThan(890);
    expect(markTtl).toBeLessThanOrEqual(900);
  });

  test('Redis unreachable: no slot is reported held and no mark is read', async () => {
    const dead = new RedisClient('redis://127.0.0.1:1', { connectionTimeout: 50, maxRetries: 0 });
    try {
      const throttle = createRedisWrongPasswordThrottle(dead, 50);
      expect(await throttle.held('a')).toBe(false);
      expect(await throttle.marked('p')).toBe(false);
      // A slot cannot be taken: the caller answers at once, neither waiting nor refusing.
      expect(await throttle.take('a', 3000)).toEqual({ kind: 'unavailable' });
    } finally {
      dead.close();
    }
  });
});

describe.skipIf(!ready)('createCredentialCore end to end', () => {
  let rateLimits: RateLimits;
  beforeAll(async () => {
    const policies = createPolicyStore(postgresPolicySource(database!));
    await policies.reload();
    rateLimits = { policies, limiter: createRedisRateLimiter(redis!) };
  });
  const core = () =>
    createCredentialCore({
      database: database!,
      redis: redis!,
      rateLimits,
      breach: { isBreached: (p) => Promise.resolve(p === 'a breached synthetic passphrase') },
      integrity: localIntegrityVerifier,
      logger,
    });

  test('a code issued by e-mail verifies with the plain code and the row is consumed', async () => {
    const email = `e2e-${run}@Example.test`;
    const hash = track(destinationHash('email', email));
    redisKeys.add(`rl:otp.verify.email:${hash}`);
    redisKeys.add(`lock:otp.verify.email:${hash}`);
    const credential = core();
    const issued = await credential.otp.issue({
      purpose: 'signup_email',
      channel: 'email',
      destination: email,
    });
    expect(issued.code).toMatch(/^[0-9]{6}$/);
    expect(issued.hint).toBe('e•••@example.test');
    // The code hash is read on the member login: the admin login reads no credential hash (TRX-253).
    const [row] = await database!.db
      .select()
      .from(otpChallenges)
      .where(eq(otpChallenges.id, issued.challengeId));
    expect(row!.codeHash.startsWith('$argon2id$')).toBe(true);
    expect(row!.codeHash).not.toContain(issued.code);
    expect(row!.maxAttempts).toBe(5);

    const wrong = issued.code === '000000' ? '000001' : '000000';
    await expect(
      credential.otp.verify({
        purpose: 'signup_email',
        channel: 'email',
        destination: email,
        code: wrong,
      }),
    ).rejects.toMatchObject({ code: 'code_wrong', details: { tries_left: 4 } });

    const challenge = await credential.otp.verify({
      purpose: 'signup_email',
      channel: 'email',
      destination: ` ${email.toUpperCase()} `,
      code: issued.code,
    });
    expect(challenge.id).toBe(issued.challengeId);
    const [after] = await database!.db
      .select()
      .from(otpChallenges)
      .where(eq(otpChallenges.id, issued.challengeId));
    expect(after!.consumedAt).not.toBeNull();
    expect(after!.attempts).toBe(1);

    // The cool-down is running in Redis.
    await expect(
      credential.otp.issue({ purpose: 'signup_email', channel: 'email', destination: email }),
    ).rejects.toMatchObject({ code: 'cooldown' });
  });

  // P-1446 (TRX-1221): every member code check claims its try before the code is checked, so
  // checks made at once never check more codes than the challenge allows, then lock. One case per
  // route's purpose and entry: by destination (verify) or by challenge id (verifyChallenge).
  const paths: {
    route: string;
    purpose: OtpPurpose;
    channel: 'email' | 'sms';
    byId: boolean;
  }[] = [
    { route: 'POST /v1/auth/email/verify', purpose: 'signup_email', channel: 'email', byId: false },
    {
      route: 'POST /v1/auth/password/reset/verify',
      purpose: 'password_reset',
      channel: 'email',
      byId: false,
    },
    { route: 'POST /v1/auth/device/verify', purpose: 'new_device', channel: 'email', byId: false },
    { route: 'a re-authenticated action', purpose: 'reauth', channel: 'email', byId: false },
    { route: 'a provider link', purpose: 'link_provider', channel: 'email', byId: false },
    { route: 'POST /v1/auth/phone/verify', purpose: 'phone_sign_in', channel: 'sms', byId: true },
    {
      route: 'POST /v1/verification/phone/confirm',
      purpose: 'phone_verify',
      channel: 'sms',
      byId: true,
    },
  ];
  for (const [index, path] of paths.entries()) {
    test(`${path.route}: parallel wrong codes check no more than the challenge's tries, then lock`, async () => {
      const digits = `${Date.now()}${index}`.slice(-9);
      const destination =
        path.channel === 'email' ? `race-${index}-${run}@example.test` : `+2348${digits}`;
      const hash = track(destinationHash(path.channel, destination));
      const verifyPolicy = path.channel === 'email' ? 'otp.verify.email' : 'otp.verify.sms';
      const sendPolicy = path.channel === 'email' ? 'otp.send.email' : 'otp.send';
      redisKeys.add(`rl:${sendPolicy}:${hash}`);
      let checked = 0;
      const credential = createCredentialCore({
        database: database!,
        redis: redis!,
        rateLimits,
        breach: { isBreached: () => Promise.resolve(false) },
        integrity: localIntegrityVerifier,
        logger,
        hasher: {
          hash: (code) => argon2CodeHasher.hash(code),
          verify: (code, codeHash) => {
            checked += 1;
            return argon2CodeHasher.verify(code, codeHash);
          },
        },
      });
      const issued = await credential.otp.issue({
        purpose: path.purpose,
        channel: path.channel,
        destination,
      });
      for (const kind of ['rl', 'lock']) {
        redisKeys.add(`${kind}:${verifyPolicy}:${hash}:${issued.challengeId}`);
      }
      const [row] = await database!.db
        .select({ max: otpChallenges.maxAttempts })
        .from(otpChallenges)
        .where(eq(otpChallenges.id, issued.challengeId));
      const max = row!.max;
      const check = (code: string) =>
        path.byId
          ? credential.otp.verifyChallenge({
              purpose: path.purpose,
              channel: path.channel,
              challengeId: issued.challengeId,
              code,
            })
          : credential.otp.verify({
              purpose: path.purpose,
              channel: path.channel,
              destination,
              code,
            });
      const wrong = issued.code === '000000' ? '000001' : '000000';
      const answers = await Promise.allSettled(Array.from({ length: 12 }, () => check(wrong)));
      const codes = answers.map((answer) =>
        answer.status === 'rejected' ? (answer.reason as ProblemError).code : 'verified',
      );
      expect(checked).toBeLessThanOrEqual(max);
      expect(codes.filter((code) => code === 'code_wrong').length).toBeLessThan(max);
      expect(codes).toContain('locked');
      expect(codes.every((code) => code === 'code_wrong' || code === 'locked')).toBe(true);
      // Locked: the right code is refused too, and is not checked.
      const before = checked;
      await expect(check(issued.code)).rejects.toMatchObject({ code: 'locked' });
      expect(checked).toBe(before);
    });
  }

  test('a new password is checked against the seeded minimum and hashed', async () => {
    const credential = core();
    await expect(credential.newPassword('short')).rejects.toMatchObject({ code: 'validation' });
    await expect(credential.newPassword('a breached synthetic passphrase')).rejects.toMatchObject({
      details: { errors: [{ path: 'password', code: 'breached' }] },
    });
    expect(
      (await credential.newPassword('a good synthetic passphrase')).startsWith('$argon2id$'),
    ).toBe(true);
  });

  test('a wrong password is counted in Redis on login.account', async () => {
    const email = `lockout-e2e-${run}@example.test`;
    const subject = track(accountSubject(email));
    redisKeys.add(`rl:login.account:${subject}`);
    redisKeys.add(`lock:login.account:${subject}`);
    const credential = core();
    await credential.lockout.assertNotLocked(email);
    expect(await credential.lockout.recordWrongPassword(email, null)).toBeNull();
    expect(await redis!.exists(`rl:login.account:${subject}`)).toBe(true);
  });
});

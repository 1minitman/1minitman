import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { ProblemError } from '../../platform/errors';
import type { Logger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimiter,
  type RateLimitPolicy,
  type RateLimits,
} from '../../platform/rate-limit';
import type {
  CodeHasher,
  CredentialConfig,
  CredentialStore,
  LockoutRecord,
  OtpChallenge,
  PolicyCounter,
} from './application/credential-ports';
import { checkIntegrity } from './application/integrity';
import {
  accountIpSubject,
  accountSubject,
  createLockoutService,
} from './application/lockout-service';
import { createOtpService, type OtpServiceDeps } from './application/otp-service';
import { checkNewPassword } from './application/passwords';
import { destinationHash, OTP_MAX_TTL_MINUTES } from './domain/otp';
import { createCredentialCore } from './index';
import {
  argon2CodeHasher,
  COOLDOWN_TIMEOUT_MS,
  createMemoryResendCooldown,
  createMemoryWrongPasswordThrottle,
  createPolicyCounter,
  createRedisResendCooldown,
  integrityVerifierFor,
  localIntegrityVerifier,
  otpCooldownKey,
  unconfiguredIntegrityVerifier,
} from './infrastructure/credential-adapters';

// MOD-03-API-01 credential core, unit level: in-memory store, cool-down and limiter, with the
// rate-limit numbers seeded by migration 0001 and the remote-config values it seeds.

/** The four policies the core uses, as seeded [TR §13.3]. */
const SEEDED: RateLimitPolicy[] = [
  ['otp.send', 'phone', 5, 3600, null],
  ['otp.verify.sms', 'phone', 3, 600, 1800],
  ['otp.verify.email', 'email', 5, 600, 900],
  // P-1050 (TRX-826; 0308): the pause is per account and address; account-wide only slows.
  ['login.account_ip', 'account', 5, 900, 900],
  ['login.account', 'account', 30, 900, null],
  // Migration 0021 (GAP-MOD03-15).
  ['otp.send.email', 'email', 5, 3600, null],
].map(([key, scope, maxRequests, windowSeconds, lockoutSeconds]) => ({
  key: key as string,
  scope: scope as RateLimitPolicy['scope'],
  maxRequests: maxRequests as number,
  windowSeconds: windowSeconds as number,
  lockoutSeconds: lockoutSeconds as number | null,
  algorithm: 'sliding_window',
  isActive: true,
}));

const START = Date.parse('2026-12-09T10:00:00Z');
const PHONE = '+234 803 123 4567';
const EMAIL = 'Synthetic.Member@Example.test';

const recordingLogger = () => {
  const lines: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) =>
    void lines.push({ level, message, fields });
  const logger: Logger = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => logger,
  };
  return { logger, lines };
};

const rateLimitsWith = async (
  policies: RateLimitPolicy[],
  limiter: RateLimiter,
): Promise<RateLimits> => {
  const store = createPolicyStore(staticPolicySource(policies));
  await store.reload();
  return { policies: store, limiter };
};

/** `otp_challenges` and `account_lockouts` in memory, with the table's rules on expiry and caps. */
const memoryStore = (clock: () => number) => {
  const challenges: OtpChallenge[] = [];
  /** The number each new challenge was given for its country (GAP-MOD18-12). */
  const phones: (string | null)[] = [];
  const lockouts: LockoutRecord[] = [];
  let consumeRace = false;
  let created = 0;
  const find = (id: string) => {
    const found = challenges.find((c) => c.id === id);
    if (!found) throw new Error(`no challenge ${id}`);
    return found;
  };
  const store: CredentialStore = {
    challengeById(id) {
      const found = challenges.find((c) => c.id === id);
      return Promise.resolve(found ? { ...found } : null);
    },
    liveChallenge(hash, purpose) {
      const live = challenges
        .filter((c) => c.destinationHash === hash && c.purpose === purpose && !c.consumedAt)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return Promise.resolve(live[0] ? { ...live[0] } : null);
    },
    createChallenge(input) {
      phones.push(input.phone);
      const now = new Date(clock());
      created += 1;
      const challenge: OtpChallenge = {
        id: `challenge-${created}`,
        purpose: input.purpose,
        channel: input.channel,
        userId: input.userId,
        destinationHash: input.destinationHash,
        codeHash: input.codeHash,
        expiresAt: new Date(
          now.getTime() + Math.min(input.ttlMinutes, OTP_MAX_TTL_MINUTES) * 60_000,
        ),
        attempts: 0,
        maxAttempts: input.maxAttempts,
        sends: 1,
        lastSentAt: now,
        lockedUntil: null,
        consumedAt: null,
        createdAt: now,
      };
      challenges.push(challenge);
      return Promise.resolve({ ...challenge });
    },
    resend(id, codeHash, ttlMinutes) {
      const c = find(id);
      const now = clock();
      c.codeHash = codeHash;
      c.sends += 1;
      c.lastSentAt = new Date(now);
      c.expiresAt = new Date(
        Math.min(now + ttlMinutes * 60_000, c.createdAt.getTime() + OTP_MAX_TTL_MINUTES * 60_000),
      );
      return Promise.resolve({ ...c });
    },
    claimTry(id) {
      const c = find(id);
      if (c.attempts >= c.maxAttempts || c.consumedAt !== null) return Promise.resolve(null);
      c.attempts += 1;
      return Promise.resolve(c.attempts);
    },
    lockChallenge(id, until) {
      find(id).lockedUntil = until;
      return Promise.resolve();
    },
    consume(id) {
      const c = find(id);
      if (consumeRace) c.consumedAt = new Date(clock());
      if (c.consumedAt) return Promise.resolve(false);
      c.consumedAt = new Date(clock());
      c.attempts = Math.max(c.attempts - 1, 0);
      return Promise.resolve(true);
    },
    recordLockout(lock) {
      lockouts.push(lock);
      return Promise.resolve();
    },
  };
  return {
    store,
    challenges,
    phones,
    lockouts,
    /** The next consume finds the row already used, as when another verify won the race. */
    loseNextRace: () => {
      consumeRace = true;
    },
  };
};

const seededConfig = (overrides: Partial<Record<keyof CredentialConfig, number>> = {}) =>
  ({
    passwordMinLength: () => Promise.resolve(overrides.passwordMinLength ?? 8),
    otpTtlMinutes: () => Promise.resolve(overrides.otpTtlMinutes ?? 10),
    otpResendSeconds: () => Promise.resolve(overrides.otpResendSeconds ?? 60),
  }) satisfies CredentialConfig;

/** A cheap stand-in for Argon2id: the code behind a prefix. */
const fakeHasher: CodeHasher = {
  hash: (code) => Promise.resolve(`fake$${code}`),
  verify: (code, hash) => Promise.resolve(hash === `fake$${code}`),
};

interface HarnessOptions {
  policies?: RateLimitPolicy[];
  limiter?: (clock: () => number) => RateLimiter;
  config?: CredentialConfig;
  counter?: PolicyCounter;
}

const harness = async (options: HarnessOptions = {}) => {
  let now = START;
  const clock = () => now;
  const limiter = options.limiter?.(clock) ?? createMemoryRateLimiter(clock);
  const rateLimits = await rateLimitsWith(options.policies ?? SEEDED, limiter);
  const { logger, lines } = recordingLogger();
  const counter = options.counter ?? createPolicyCounter(rateLimits, logger);
  const memory = memoryStore(clock);
  let next = 0;
  const codes = ['111111', '222222', '333333', '444444', '555555', '666666', '777777'];
  const deps: OtpServiceDeps = {
    store: memory.store,
    cooldown: createMemoryResendCooldown(clock),
    config: options.config ?? seededConfig(),
    counter,
    hasher: fakeHasher,
    now: () => new Date(clock()),
    generate: () => codes[next++ % codes.length]!,
  };
  return {
    otp: createOtpService(deps),
    lockout: createLockoutService({ store: memory.store, counter, now: () => new Date(clock()) }),
    memory,
    counter,
    lines,
    advance: (seconds: number) => {
      now += seconds * 1000;
    },
    now: () => now,
  };
};

/** The ProblemError a promise rejects with. */
const problemOf = async (work: Promise<unknown>): Promise<ProblemError> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a ProblemError, got a result');
};

const secondsUntil = (problem: ProblemError, from: number) =>
  (Date.parse(String(problem.details.until)) - from) / 1000;

const smsIssue = { purpose: 'phone_verify', channel: 'sms', destination: PHONE } as const;
const emailIssue = { purpose: 'signup_email', channel: 'email', destination: EMAIL } as const;

describe('issuing a code (rule 6)', () => {
  test('a new challenge takes max_attempts from the channel policy', async () => {
    const h = await harness();
    const sms = await h.otp.issue({ ...smsIssue, userId: null, deviceId: null, ip: '192.0.2.1' });
    expect(sms).toMatchObject({ code: '111111', hint: '•••• 4567' });
    expect(sms.expiresAt.getTime()).toBe(START + 600_000);
    expect(sms.resendAt.getTime()).toBe(START + 60_000);
    const email = await h.otp.issue(emailIssue);
    expect(email.hint).toBe('s•••@example.test');
    expect(h.memory.challenges.map((c) => [c.channel, c.maxAttempts])).toEqual([
      ['sms', 3],
      ['email', 5],
    ]);
    // GAP-MOD18-12: the SMS code's number goes to the store for its country; an e-mail's none.
    expect(h.memory.phones).toEqual([PHONE, null]);
    const [first] = h.memory.challenges;
    expect(first!.destinationHash).toBe(destinationHash('sms', PHONE));
    expect(first!.codeHash).toBe('fake$111111');
  });

  test('a second code inside otp.resend_seconds is 409 cooldown with until', async () => {
    const h = await harness();
    await h.otp.issue(smsIssue);
    h.advance(20);
    const problem = await problemOf(h.otp.issue({ ...smsIssue, channel: 'voice' }));
    expect(problem.code).toBe('cooldown');
    expect(problem.status).toBe(409);
    expect(secondsUntil(problem, h.now())).toBe(40);
    // Across purposes too: one code per destination.
    const other = await problemOf(h.otp.issue({ ...smsIssue, purpose: 'phone_sign_in' }));
    expect(other.code).toBe('cooldown');
  });

  test('the sixth send to a number in an hour is 429 rate_limited', async () => {
    const h = await harness();
    for (let i = 0; i < 5; i += 1) {
      await h.otp.issue({ ...smsIssue, purpose: i % 2 ? 'phone_verify' : 'phone_sign_in' });
      h.advance(61);
    }
    const problem = await problemOf(h.otp.issue(smsIssue));
    expect(problem.code).toBe('rate_limited');
    expect(problem.status).toBe(429);
    expect(Number(problem.details.retry_after_seconds)).toBeGreaterThan(0);
    expect(Number(problem.details.retry_after_seconds)).toBeLessThanOrEqual(3600);
  });

  test('sends to an address are counted by otp.send.email: the sixth in an hour is 429', async () => {
    const h = await harness();
    for (let i = 0; i < 5; i += 1) {
      await h.otp.issue({ ...emailIssue, purpose: i % 2 ? 'signup_email' : 'password_reset' });
      h.advance(61);
    }
    const problem = await problemOf(h.otp.issue(emailIssue));
    expect(problem.code).toBe('rate_limited');
  });

  test('without the otp.send.email row, sends to an address are not counted (interim)', async () => {
    const h = await harness({ policies: SEEDED.filter((p) => p.key !== 'otp.send.email') });
    for (let i = 0; i < 7; i += 1) {
      await h.otp.issue({ ...emailIssue, purpose: i % 2 ? 'signup_email' : 'password_reset' });
      h.advance(61);
    }
    expect(h.memory.challenges.length).toBeGreaterThanOrEqual(2);
  });

  test('a live challenge carries the resend; a new code is set and sends goes up', async () => {
    const h = await harness();
    const first = await h.otp.issue(smsIssue);
    h.advance(61);
    const second = await h.otp.issue(smsIssue);
    expect(second.challengeId).toBe(first.challengeId);
    expect(second.code).toBe('222222');
    expect(h.memory.challenges).toHaveLength(1);
    expect(h.memory.challenges[0]).toMatchObject({ sends: 2, codeHash: 'fake$222222' });
    expect(second.resendAt.getTime()).toBe(h.now() + 60_000);
    // The challenge's ten minutes still bound the code.
    expect(second.expiresAt.getTime()).toBe(START + 600_000);
  });

  test('a resend on another phone channel starts a new challenge, verified on that channel', async () => {
    const h = await harness();
    const first = await h.otp.issue(smsIssue);
    h.advance(61);
    const second = await h.otp.issue({ ...smsIssue, channel: 'whatsapp' });
    expect(second.challengeId).not.toBe(first.challengeId);
    expect(h.memory.challenges.map((c) => c.channel)).toEqual(['sms', 'whatsapp']);
    const used = await h.otp.verify({ ...smsIssue, channel: 'whatsapp', code: second.code });
    expect(used.id).toBe(second.challengeId);
  });

  test('a new challenge starts when the live one cannot carry another send', async () => {
    const h = await harness();
    const first = await h.otp.issue(emailIssue);
    // 540 s in: exactly otp.resend_seconds of life remain, not more.
    h.advance(540);
    const second = await h.otp.issue(emailIssue);
    expect(second.challengeId).not.toBe(first.challengeId);
    expect(h.memory.challenges).toHaveLength(2);
  });

  test('a new challenge starts after five sends on one', async () => {
    // Without the hourly e-mail cap, so the sixth send reaches the challenge's own cap of five.
    const h = await harness({ policies: SEEDED.filter((p) => p.key !== 'otp.send.email') });
    const ids = new Set<string>();
    for (let i = 0; i < 6; i += 1) {
      ids.add((await h.otp.issue(emailIssue)).challengeId);
      h.advance(61);
    }
    expect(h.memory.challenges.map((c) => c.sends)).toEqual([5, 1]);
    expect(ids.size).toBe(2);
  });

  test('a missing verify policy is 503 dependency_unavailable', async () => {
    const h = await harness({ policies: SEEDED.filter((p) => p.key !== 'otp.verify.sms') });
    const problem = await problemOf(h.otp.issue(smsIssue));
    expect(problem.code).toBe('dependency_unavailable');
    expect(problem.status).toBe(503);
    expect(h.memory.challenges).toHaveLength(0);
  });

  test('otp.ttl_minutes above ten is 503, never a longer code', async () => {
    const h = await harness({ config: seededConfig({ otpTtlMinutes: 11 }) });
    expect((await problemOf(h.otp.issue(emailIssue))).code).toBe('dependency_unavailable');
  });

  test('a send counter that refuses (fail closed) is 503', async () => {
    const h = await harness();
    const refusing: PolicyCounter = {
      ...h.counter,
      hit: (key) =>
        Promise.resolve({
          outcome: 'unavailable',
          policy: SEEDED.find((p) => p.key === key)!,
          refuse: true,
        }),
    };
    const g = await harness({ counter: refusing });
    expect((await problemOf(g.otp.issue(smsIssue))).code).toBe('dependency_unavailable');
  });

  test('a send counter that is down on a fail-open policy lets the code go', async () => {
    const throwing = (clock: () => number): RateLimiter => {
      const inner = createMemoryRateLimiter(clock);
      return {
        consume: () => Promise.reject(new Error('redis down')),
        lockRemaining: (key) => inner.lockRemaining(key),
      };
    };
    const h = await harness({ limiter: throwing });
    expect((await h.otp.issue(smsIssue)).code).toBe('111111');
    expect(h.lines.some((l) => l.level === 'warn' && l.message.includes('fail open'))).toBe(true);
  });
});

describe('defaults', () => {
  test('without an injected clock or generator the service uses the wall clock and a random code', async () => {
    const h = await harness();
    const otp = createOtpService({
      store: h.memory.store,
      cooldown: createMemoryResendCooldown(),
      config: seededConfig(),
      counter: h.counter,
      hasher: fakeHasher,
    });
    const issued = await otp.issue(emailIssue);
    expect(issued.code).toMatch(/^[0-9]{6}$/);
    // resendAt follows the row's last_sent_at (the store's clock), not the service clock.
    expect(issued.resendAt.getTime()).toBe(START + 60_000);
  });
});

describe('verifying a code (rule 7)', () => {
  const smsVerify = (code: string) => ({ ...smsIssue, code });
  const emailVerify = (code: string) => ({ ...emailIssue, code });

  test('the right code consumes and returns the challenge', async () => {
    const h = await harness();
    const issued = await h.otp.issue({
      ...smsIssue,
      userId: '00000000-0000-7000-8000-000000000001',
    });
    const challenge = await h.otp.verify(smsVerify(issued.code));
    expect(challenge).toMatchObject({
      id: issued.challengeId,
      userId: '00000000-0000-7000-8000-000000000001',
    });
    expect(h.memory.challenges[0]!.consumedAt).not.toBeNull();
    // Used: nothing live is left.
    expect((await problemOf(h.otp.verify(smsVerify(issued.code)))).code).toBe('code_expired');
  });

  test('a verify that loses the consume race is 410 code_expired', async () => {
    const h = await harness();
    const issued = await h.otp.issue(smsIssue);
    h.memory.loseNextRace();
    const problem = await problemOf(h.otp.verify(smsVerify(issued.code)));
    expect(problem.code).toBe('code_expired');
    expect(problem.status).toBe(410);
  });

  test('wrong SMS codes: tries_left 2 then 1, the third locks for 1800 s', async () => {
    const h = await harness();
    const issued = await h.otp.issue(smsIssue);
    const first = await problemOf(h.otp.verify(smsVerify('000000')));
    expect(first.code).toBe('code_wrong');
    expect(first.status).toBe(422);
    expect(first.details.tries_left).toBe(2);
    expect((await problemOf(h.otp.verify(smsVerify('000001')))).details.tries_left).toBe(1);
    const third = await problemOf(h.otp.verify(smsVerify('000002')));
    expect(third.code).toBe('locked');
    expect(third.status).toBe(423);
    expect(secondsUntil(third, h.now())).toBe(1800);
    expect(h.memory.challenges[0]!.lockedUntil?.toISOString()).toBe(third.details.until as string);
    expect(h.memory.lockouts).toEqual([
      {
        subjectKind: 'phone',
        subjectHash: destinationHash('sms', PHONE),
        userId: null,
        reason: 'wrong_code',
        lockedUntil: new Date(h.now() + 1_800_000),
      },
    ]);

    // While locked: the right code of that challenge is 423.
    h.advance(100);
    const again = await problemOf(h.otp.verify(smsVerify(issued.code)));
    expect(again.code).toBe('locked');
    expect(secondsUntil(again, h.now())).toBe(1700);
    expect(h.memory.lockouts).toHaveLength(1);

    // P-1050 (TRX-826): the lock is that code's, not the number's: after the cool-down the owner
    // gets a fresh code (bounded by otp.send) and it works, so a stranger's guesses lock nobody out.
    const fresh = await h.otp.issue(smsIssue);
    expect(fresh.challengeId).not.toBe(issued.challengeId);
    expect((await h.otp.verify(smsVerify(fresh.code))).id).toBe(fresh.challengeId);
  });

  test('wrong e-mail codes: five tries then a 900 s wait', async () => {
    const h = await harness();
    await h.otp.issue({ ...emailIssue, userId: '00000000-0000-7000-8000-000000000002' });
    const left: unknown[] = [];
    for (let i = 0; i < 4; i += 1) {
      left.push((await problemOf(h.otp.verify(emailVerify(`00000${i}`)))).details.tries_left);
    }
    expect(left).toEqual([4, 3, 2, 1]);
    const fifth = await problemOf(h.otp.verify(emailVerify('000009')));
    expect(fifth.code).toBe('locked');
    expect(secondsUntil(fifth, h.now())).toBe(900);
    expect(h.memory.lockouts).toEqual([
      expect.objectContaining({
        subjectKind: 'email',
        subjectHash: destinationHash('email', EMAIL),
        userId: '00000000-0000-7000-8000-000000000002',
        reason: 'wrong_code',
      }),
    ]);
    // P-1050: a fresh code after the cool-down is not refused by the lock.
    h.advance(61);
    expect((await h.otp.issue(emailIssue)).challengeId).toBeTruthy();
  });

  test('text that is not six digits counts as a wrong code', async () => {
    const h = await harness();
    await h.otp.issue(smsIssue);
    for (const [bad, left] of [
      ['12345', 2],
      ['abcdef', 1],
    ] as const) {
      const problem = await problemOf(h.otp.verify(smsVerify(bad)));
      expect(problem.code).toBe('code_wrong');
      expect(problem.details.tries_left).toBe(left);
    }
    expect(h.memory.challenges[0]!.attempts).toBe(2);
  });

  test('an expired challenge, or none, is 410 and counts nothing', async () => {
    const h = await harness();
    expect((await problemOf(h.otp.verify(smsVerify('111111')))).code).toBe('code_expired');
    const issued = await h.otp.issue(smsIssue);
    h.advance(600);
    expect((await problemOf(h.otp.verify(smsVerify(issued.code)))).code).toBe('code_expired');
    expect(h.memory.challenges[0]!.attempts).toBe(0);
  });

  test('a challenge for another channel is 410', async () => {
    const h = await harness();
    const issued = await h.otp.issue(smsIssue);
    const problem = await problemOf(h.otp.verify({ ...smsVerify(issued.code), channel: 'voice' }));
    expect(problem.code).toBe('code_expired');
    expect(h.memory.challenges[0]!.consumedAt).toBeNull();
  });

  test('a locked challenge is 423 even when the counter lock is gone', async () => {
    const h = await harness();
    const issued = await h.otp.issue(smsIssue);
    const until = new Date(h.now() + 300_000);
    await h.memory.store.lockChallenge(issued.challengeId, until);
    const problem = await problemOf(h.otp.verify(smsVerify(issued.code)));
    expect(problem).toMatchObject({ code: 'locked', details: { until: until.toISOString() } });
  });

  test('a wrong code when the limiter is down on a fail-closed policy is 503', async () => {
    const throwing = (clock: () => number): RateLimiter => {
      const inner = createMemoryRateLimiter(clock);
      return {
        consume: (keys, rule) =>
          keys.counter.startsWith('rl:otp.verify')
            ? Promise.reject(new Error('redis down'))
            : inner.consume(keys, rule),
        lockRemaining: (key) => inner.lockRemaining(key),
      };
    };
    const h = await harness({ limiter: throwing });
    await h.otp.issue(smsIssue);
    const problem = await problemOf(h.otp.verify(smsVerify('000000')));
    expect(problem.code).toBe('dependency_unavailable');
    expect(h.lines.some((l) => l.level === 'error' && l.message.includes('fail closed'))).toBe(
      true,
    );
  });

  test('a lock that cannot be read refuses verify (503); issue does not read it (P-1050)', async () => {
    const h = await harness({
      limiter: (clock) => ({
        consume: (keys, rule) => createMemoryRateLimiter(clock).consume(keys, rule),
        lockRemaining: () => Promise.reject(new Error('redis down')),
      }),
    });
    await h.otp.issue(smsIssue);
    expect((await problemOf(h.otp.verify(smsVerify('111111')))).code).toBe(
      'dependency_unavailable',
    );
  });

  test('attempts at the cap on an inactive verify policy give tries_left 0, no lock', async () => {
    const inactive = SEEDED.map((p) =>
      p.key === 'otp.verify.email' ? { ...p, isActive: false } : p,
    );
    const g = await harness({ policies: inactive });
    // A challenge created while the policy was active; its wrong tries are capped by the row.
    await g.memory.store.createChallenge({
      purpose: emailIssue.purpose,
      channel: 'email',
      userId: null,
      destinationHash: destinationHash('email', EMAIL),
      destinationHint: 'x',
      newEmail: null,
      codeHash: 'fake$111111',
      ttlMinutes: 10,
      maxAttempts: 1,
      deviceId: null,
      ip: null,
      phone: null,
    });
    const problem = await problemOf(g.otp.verify(emailVerify('000000')));
    expect(problem).toMatchObject({ code: 'code_wrong', details: { tries_left: 0 } });
    expect(g.memory.lockouts).toHaveLength(0);
  });
});

describe('verifying a code by challenge id (API-07, GAP-MOD03-40)', () => {
  const byId = (challengeId: string, code: string) => ({
    purpose: smsIssue.purpose,
    channel: smsIssue.channel,
    challengeId,
    code,
  });

  test('the right code consumes the named challenge; used, it is 410', async () => {
    const h = await harness();
    const issued = await h.otp.issue(smsIssue);
    expect((await h.otp.verifyChallenge(byId(issued.challengeId, issued.code))).id).toBe(
      issued.challengeId,
    );
    const again = await problemOf(h.otp.verifyChallenge(byId(issued.challengeId, issued.code)));
    expect(again.code).toBe('code_expired');
  });

  test('an unknown id, or a challenge of another purpose, is 410 and counts nothing', async () => {
    const h = await harness();
    expect((await problemOf(h.otp.verifyChallenge(byId('challenge-9', '111111')))).code).toBe(
      'code_expired',
    );
    const issued = await h.otp.issue(smsIssue);
    const other = await problemOf(
      h.otp.verifyChallenge({ ...byId(issued.challengeId, issued.code), purpose: 'new_device' }),
    );
    expect(other.code).toBe('code_expired');
    expect(h.memory.challenges[0]!).toMatchObject({ attempts: 0, consumedAt: null });
  });

  test('wrong codes count against the destination and lock it, as by destination', async () => {
    const h = await harness();
    const issued = await h.otp.issue(smsIssue);
    expect(
      (await problemOf(h.otp.verifyChallenge(byId(issued.challengeId, '000000')))).details
        .tries_left,
    ).toBe(2);
    await problemOf(h.otp.verifyChallenge(byId(issued.challengeId, '000001')));
    const third = await problemOf(h.otp.verifyChallenge(byId(issued.challengeId, '000002')));
    expect(third.code).toBe('locked');
    // The lock is the number's: verifying by destination is refused too.
    expect((await problemOf(h.otp.verify({ ...smsIssue, code: issued.code }))).code).toBe('locked');
    const named = await problemOf(h.otp.verifyChallenge(byId(issued.challengeId, issued.code)));
    expect(named.code).toBe('locked');
  });

  test('a used challenge is 410 for any code, and a wrong one is not counted', async () => {
    const h = await harness();
    const issued = await h.otp.issue(smsIssue);
    await h.otp.verifyChallenge(byId(issued.challengeId, issued.code));
    const replay = await problemOf(h.otp.verifyChallenge(byId(issued.challengeId, '000000')));
    expect(replay.code).toBe('code_expired');
    expect(h.memory.challenges[0]!.attempts).toBe(0);
  });

  test("a code's lock holds for that code only: another live code to the destination still verifies (P-1050)", async () => {
    const h = await harness();
    const issued = await h.otp.issue(smsIssue);
    // A second live challenge to the same number, its own row never locked.
    await h.memory.store.createChallenge({
      purpose: smsIssue.purpose,
      channel: 'sms',
      userId: null,
      destinationHash: destinationHash('sms', PHONE),
      destinationHint: 'x',
      newEmail: null,
      codeHash: 'fake$111111',
      ttlMinutes: 10,
      maxAttempts: 3,
      deviceId: null,
      ip: null,
      phone: null,
    });
    const other = h.memory.challenges.find((c) => c.id !== issued.challengeId)!;
    for (const wrong of ['000000', '000001', '000002']) {
      await problemOf(h.otp.verifyChallenge(byId(issued.challengeId, wrong)));
    }
    expect(other.lockedUntil).toBeNull();
    const right = await h.otp.verifyChallenge(byId(other.id, '111111'));
    expect(right.id).toBe(other.id);
  });
});

describe('the challenge row caps tries too', () => {
  test('attempts at max_attempts lock for the policy lockout though the counter has room', async () => {
    const h = await harness();
    await h.memory.store.createChallenge({
      purpose: smsIssue.purpose,
      channel: 'sms',
      userId: null,
      destinationHash: destinationHash('sms', PHONE),
      destinationHint: 'x',
      newEmail: null,
      codeHash: 'fake$111111',
      ttlMinutes: 10,
      maxAttempts: 1,
      deviceId: null,
      ip: null,
      phone: null,
    });
    const problem = await problemOf(h.otp.verify({ ...smsIssue, code: '000000' }));
    expect(problem.code).toBe('locked');
    expect(secondsUntil(problem, h.now())).toBe(1800);
    expect(h.memory.lockouts).toHaveLength(1);
  });
});

describe('sign-in lockout (rule 8)', () => {
  test('four wrong passwords start nothing; the fifth starts a 900 s pause', async () => {
    const h = await harness();
    const userId = '00000000-0000-7000-8000-000000000003';
    for (let i = 0; i < 4; i += 1) {
      expect(await h.lockout.recordWrongPassword(EMAIL, userId)).toBeNull();
    }
    const until = await h.lockout.recordWrongPassword(` ${EMAIL.toUpperCase()} `, userId);
    expect(until?.getTime()).toBe(h.now() + 900_000);
    expect(h.memory.lockouts).toEqual([
      {
        subjectKind: 'account',
        subjectHash: accountIpSubject(EMAIL, null),
        userId,
        reason: 'wrong_password',
        lockedUntil: until!,
      },
    ]);
    h.advance(300);
    const problem = await problemOf(h.lockout.assertNotLocked(EMAIL));
    expect(problem.code).toBe('locked');
    expect(secondsUntil(problem, h.now())).toBe(600);
    // A wrong password during the pause starts nothing new and writes no second row.
    expect((await h.lockout.recordWrongPassword(EMAIL, userId))?.getTime()).toBe(h.now() + 600_000);
    expect(h.memory.lockouts).toHaveLength(1);
    h.advance(601);
    expect(await h.lockout.assertNotLocked(EMAIL)).toBeUndefined();
  });

  test('P-1050: five wrong passwords from one address pause that address only; the owner elsewhere is not paused', async () => {
    const h = await harness();
    for (let i = 0; i < 5; i += 1) await h.lockout.recordWrongPassword(EMAIL, null, '198.51.100.1');
    expect((await problemOf(h.lockout.assertNotLocked(EMAIL, '198.51.100.1'))).code).toBe('locked');
    expect(await h.lockout.assertNotLocked(EMAIL, '203.0.113.7')).toBeUndefined();
  });

  test('P-1050: the pause covers the whole IPv6 /64 the wrong passwords came from', async () => {
    const h = await harness();
    for (let i = 0; i < 5; i += 1) {
      await h.lockout.recordWrongPassword(EMAIL, null, `2001:db8:5:6::${i + 1}`);
    }
    expect((await problemOf(h.lockout.assertNotLocked(EMAIL, '2001:db8:5:6:ffff::1'))).code).toBe(
      'locked',
    );
    expect(await h.lockout.assertNotLocked(EMAIL, '2001:db8:5:7::1')).toBeUndefined();
  });

  test('P-1050: past the account-wide count a wrong password is slowed, never locked', async () => {
    const h = await harness({
      policies: SEEDED.map((p) => (p.key === 'login.account' ? { ...p, maxRequests: 2 } : p)),
    });
    const slept: number[] = [];
    const lockout = createLockoutService({
      store: h.memory.store,
      counter: h.counter,
      wrongPasswordDelayMs: () => Promise.resolve(2000),
      sleep: (ms) => (slept.push(ms), Promise.resolve()),
      now: () => new Date(h.now()),
    });
    // Two addresses, two tries each: four wrong passwords for the account, none paused.
    for (const ip of ['198.51.100.1', '198.51.100.1', '203.0.113.7', '203.0.113.7']) {
      expect(await lockout.recordWrongPassword(EMAIL, null, ip)).toBeNull();
    }
    expect(slept).toEqual([2000, 2000]);
    expect(await lockout.assertNotLocked(EMAIL, '192.0.2.9')).toBeUndefined();
  });

  describe('P-1050: one held answer per account (coordinator, 26 Dec 2026)', () => {
    const OWNER_IP = '203.0.113.7';
    const GUESSER_IP = '198.51.100.1';
    const OTHER_GUESSER_IP = '198.51.100.2';
    /** A wait the test ends by hand, so a guesser's answer stays held while others arrive. */
    const setup = async () => {
      const h = await harness({
        policies: SEEDED.map((p) => (p.key === 'login.account' ? { ...p, maxRequests: 1 } : p)),
      });
      const waits: (() => void)[] = [];
      const throttle = createMemoryWrongPasswordThrottle(() => h.now());
      const lockout = createLockoutService({
        store: h.memory.store,
        counter: h.counter,
        throttle,
        wrongPasswordDelayMs: () => Promise.resolve(2000),
        sleep: () => new Promise<void>((resolve) => waits.push(resolve)),
        now: () => new Date(h.now()),
      });
      return { h, lockout, waits, throttle };
    };

    test('a held answer takes the slot; a second guess past the count, while it is held, is 429 at once', async () => {
      const { lockout, waits } = await setup();
      // The first wrong password is within the count (1); the second is past it and is held.
      expect(await lockout.recordWrongPassword(EMAIL, null, GUESSER_IP)).toBeNull();
      const held = lockout.recordWrongPassword(EMAIL, null, GUESSER_IP);
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(waits).toHaveLength(1);
      // The same address again: refused before its password is read.
      const before = await problemOf(lockout.assertNotLocked(EMAIL, GUESSER_IP));
      expect(before.code).toBe('rate_limited');
      expect(before.details.retry_after_seconds).toBe(2);
      // A fresh, unmarked address past the count while the slot is held: its password is checked
      // (that is how it got here), it is answered 429 at once without waiting, and it is marked, so
      // its next try is refused before its password is read. Held answers stay one per account.
      const extra = await problemOf(lockout.recordWrongPassword(EMAIL, null, OTHER_GUESSER_IP));
      expect(extra.code).toBe('rate_limited');
      expect(waits).toHaveLength(1);
      expect((await problemOf(lockout.assertNotLocked(EMAIL, OTHER_GUESSER_IP))).code).toBe(
        'rate_limited',
      );
      waits[0]!();
      expect(await held).toBeNull();
    });

    test("a fresh address's password is checked (and a right one signs in) while another address holds the slot", async () => {
      const { lockout, waits } = await setup();
      await lockout.recordWrongPassword(EMAIL, null, GUESSER_IP);
      const held = lockout.recordWrongPassword(EMAIL, null, GUESSER_IP);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(waits).toHaveLength(1);
      // The owner, from an address with no wrong password past the count, is not refused.
      expect(await lockout.assertNotLocked(EMAIL, OWNER_IP)).toBeUndefined();
      waits[0]!();
      await held;
    });

    test('once the slot is free, the marked address waits again rather than being refused', async () => {
      const { lockout, waits } = await setup();
      await lockout.recordWrongPassword(EMAIL, null, GUESSER_IP);
      const first = lockout.recordWrongPassword(EMAIL, null, GUESSER_IP);
      await new Promise((resolve) => setTimeout(resolve, 0));
      waits[0]!();
      await first;
      expect(await lockout.assertNotLocked(EMAIL, GUESSER_IP)).toBeUndefined();
    });

    test('a throttle that cannot answer slows nobody and refuses nobody: the owner signs in', async () => {
      const { h } = await setup();
      // As the Redis adapter answers when Redis fails (credential-core.integration.test.ts):
      // no slot held, no mark, and a slot that cannot be taken. Failing open means not waiting
      // (review of #1023): every guess past the count is answered at once, none 429.
      let slept = 0;
      const down = createLockoutService({
        store: h.memory.store,
        counter: h.counter,
        throttle: {
          take: () => Promise.resolve({ kind: 'unavailable' }),
          release: () => Promise.resolve(),
          held: () => Promise.resolve(false),
          mark: () => Promise.resolve(),
          marked: () => Promise.resolve(false),
        },
        wrongPasswordDelayMs: () => Promise.resolve(2000),
        sleep: () => {
          slept += 1;
          return Promise.resolve();
        },
        now: () => new Date(h.now()),
      });
      // Each guess resolves (a lock may start, which is the policies' answer, not the throttle's);
      // none is refused 429 and none waits.
      // login.account is 1 here, so guesses 2 and 3 are past the account-wide count.
      for (let i = 0; i < 3; i += 1) {
        await down.recordWrongPassword(EMAIL, null, GUESSER_IP); // a 429 would reject here
      }
      expect(slept).toBe(0);
      expect(await down.assertNotLocked(EMAIL, OWNER_IP)).toBeUndefined();
      expect(await down.assertNotLocked(EMAIL, GUESSER_IP)).toBeUndefined();
    });

    test('re-auth (no address) is never answered 429: with the slot busy it goes on at once', async () => {
      const { lockout, waits } = await setup();
      await lockout.recordWrongPassword(EMAIL, null, GUESSER_IP);
      const held = lockout.recordWrongPassword(EMAIL, null, GUESSER_IP);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await lockout.assertNotLocked(EMAIL)).toBeUndefined();
      expect(await lockout.recordWrongPassword(EMAIL, null)).toBeNull();
      expect(waits).toHaveLength(1);
      waits[0]!();
      await held;
    });
  });

  test('another account is not paused', async () => {
    const h = await harness();
    for (let i = 0; i < 5; i += 1) await h.lockout.recordWrongPassword(EMAIL, null);
    expect(await h.lockout.assertNotLocked('other@example.test')).toBeUndefined();
  });

  test('a limiter that is down refuses (fail closed, 503)', async () => {
    const h = await harness({
      limiter: () => ({
        consume: () => Promise.reject(new Error('redis down')),
        lockRemaining: () => Promise.resolve(0),
      }),
    });
    expect((await problemOf(h.lockout.recordWrongPassword(EMAIL, null))).code).toBe(
      'dependency_unavailable',
    );
  });

  test('the account subject is the sha256 of the trimmed, lower-cased address', () => {
    expect(accountSubject('  Ada@Example.COM ')).toBe(accountSubject('ada@example.com'));
    expect(accountSubject('ada@example.com')).toBe(
      new Bun.CryptoHasher('sha256').update('ada@example.com').digest('hex'),
    );
  });

  test('the default clock is the wall clock', async () => {
    const limiter = createMemoryRateLimiter();
    const rateLimits = await rateLimitsWith(SEEDED, limiter);
    const counter = createPolicyCounter(rateLimits, recordingLogger().logger);
    const lockout = createLockoutService({ store: memoryStore(Date.now).store, counter });
    let until: Date | null = null;
    for (let i = 0; i < 5; i += 1) until = await lockout.recordWrongPassword(EMAIL, null);
    expect(Math.abs(until!.getTime() - (Date.now() + 900_000))).toBeLessThan(5_000);
    const problem = await problemOf(lockout.assertNotLocked(EMAIL));
    expect(problem.code).toBe('locked');
  });
});

describe('a new password (rule 5)', () => {
  const breached = 'a breached synthetic passphrase';
  const seen: string[] = [];
  const deps = {
    config: seededConfig(),
    breach: {
      isBreached: (password: string) => {
        seen.push(password);
        return Promise.resolve(password === breached);
      },
    },
  };

  test('too short, too long and breached are 422 validation on password', async () => {
    for (const [raw, code] of [
      ['short', 'too_short'],
      ['x'.repeat(129), 'too_long'],
      [breached, 'breached'],
    ] as const) {
      const problem = await problemOf(checkNewPassword(deps, raw));
      expect(problem.code).toBe('validation');
      expect(problem.status).toBe(422);
      const errors = problem.details.errors as { path: string; code: string; message: string }[];
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ path: 'password', code });
      expect(errors[0]!.message.length).toBeGreaterThan(0);
    }
  });

  test('a good password returns an Argon2id hash; the breach check sees it in NFC', async () => {
    seen.length = 0;
    const decomposed = 'Café synthetic passphrase';
    const hash = await checkNewPassword(deps, decomposed);
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(seen).toEqual([decomposed.normalize('NFC')]);
    expect(seen[0]).not.toBe(decomposed);
    expect(await Bun.password.verify(decomposed.normalize('NFC'), hash)).toBe(true);
  });

  test('the minimum length comes from remote config', async () => {
    const strict = { ...deps, config: seededConfig({ passwordMinLength: 30 }) };
    expect(
      (
        (await problemOf(checkNewPassword(strict, 'twenty-nine characters long..'))).details
          .errors as { code: string }[]
      )[0]!.code,
    ).toBe('too_short');
  });
});

describe('device integrity (rule 10)', () => {
  const input = { platform: 'android', token: null, nonce: 'n-1' } as const;
  const fixed = (
    verdict: 'failed' | 'unavailable' | 'meets_strong' | 'meets_device' | 'meets_basic',
  ) => ({
    verify: () => Promise.resolve(verdict),
  });

  test('failed is 403 integrity_failed', async () => {
    const { logger } = recordingLogger();
    const problem = await problemOf(checkIntegrity(fixed('failed'), logger, input));
    expect(problem.code).toBe('integrity_failed');
    expect(problem.status).toBe(403);
  });

  test('unavailable goes on and logs a warning with the platform', async () => {
    const { logger, lines } = recordingLogger();
    expect(await checkIntegrity(fixed('unavailable'), logger, input)).toBe('unavailable');
    expect(lines).toEqual([
      {
        level: 'warn',
        message: 'device integrity verdict unavailable',
        fields: { platform: 'android' },
      },
    ]);
  });

  test('every meets_* verdict passes without a log line', async () => {
    const { logger, lines } = recordingLogger();
    for (const verdict of ['meets_strong', 'meets_device', 'meets_basic'] as const) {
      expect(await checkIntegrity(fixed(verdict), logger, input)).toBe(verdict);
    }
    expect(lines).toHaveLength(0);
  });
});

describe('adapters', () => {
  test('the memory cool-down reports the seconds left, rounded up, at least 1', async () => {
    let now = START;
    const cooldown = createMemoryResendCooldown(() => now);
    expect(await cooldown.start('h', 60)).toEqual({ started: true });
    now += 20_500;
    expect(await cooldown.start('h', 60)).toEqual({ started: false, remainingSeconds: 40 });
    expect(await cooldown.start('other', 60)).toEqual({ started: true });
    now += 39_000;
    expect(await cooldown.start('h', 60)).toEqual({ started: false, remainingSeconds: 1 });
    now += 500;
    expect(await cooldown.start('h', 60)).toEqual({ started: true });
    expect(await createMemoryResendCooldown().start('h', 1)).toEqual({ started: true });
  });

  test('the Redis cool-down key is otp:cooldown:<hash>', () => {
    expect(otpCooldownKey('abc')).toBe('otp:cooldown:abc');
    expect(COOLDOWN_TIMEOUT_MS).toBe(100);
  });

  test('the Redis cool-down: SET NX EX, then TTL; an odd TTL falls back to the full time', async () => {
    const calls: [string, string[]][] = [];
    const replies: unknown[] = ['OK', null, 42, null, -2];
    const redis = {
      send: (command: string, args: string[]) => {
        calls.push([command, args]);
        return Promise.resolve(replies.shift());
      },
    } as unknown as RedisClient;
    const cooldown = createRedisResendCooldown(redis);
    expect(await cooldown.start('abc', 60)).toEqual({ started: true });
    expect(await cooldown.start('abc', 60)).toEqual({ started: false, remainingSeconds: 42 });
    expect(await cooldown.start('abc', 60)).toEqual({ started: false, remainingSeconds: 60 });
    expect(calls[0]).toEqual(['SET', ['otp:cooldown:abc', '1', 'NX', 'EX', '60']]);
    expect(calls[1]).toEqual(['SET', ['otp:cooldown:abc', '1', 'NX', 'EX', '60']]);
    expect(calls[2]).toEqual(['TTL', ['otp:cooldown:abc']]);
  });

  test('the Redis cool-down is 503 when Redis fails or does not answer in time', async () => {
    const failing = { send: () => Promise.reject(new Error('down')) } as unknown as RedisClient;
    expect((await problemOf(createRedisResendCooldown(failing).start('a', 60))).code).toBe(
      'dependency_unavailable',
    );
    const silent = { send: () => new Promise(() => {}) } as unknown as RedisClient;
    expect((await problemOf(createRedisResendCooldown(silent, 5).start('a', 60))).code).toBe(
      'dependency_unavailable',
    );
  });

  test('the Argon2id code hasher round-trips', async () => {
    const hash = await argon2CodeHasher.hash('012345');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await argon2CodeHasher.verify('012345', hash)).toBe(true);
    expect(await argon2CodeHasher.verify('012346', hash)).toBe(false);
  });

  test('the local verifier reads local:<verdict>; anything else is unavailable', async () => {
    const verify = (token: string | null) =>
      localIntegrityVerifier.verify({ platform: 'ios', token, nonce: 'n' });
    for (const verdict of ['meets_strong', 'meets_device', 'meets_basic', 'failed'] as const) {
      expect(await verify(`local:${verdict}`)).toBe(verdict);
    }
    for (const junk of [null, '', 'local:', 'local:nope', 'meets_strong', 'LOCAL:failed']) {
      expect(await verify(junk)).toBe('unavailable');
    }
    expect(
      await unconfiguredIntegrityVerifier.verify({
        platform: 'android',
        token: 'local:failed',
        nonce: 'n',
      }),
    ).toBe('unavailable');
  });

  test('local uses the local verifier; every other environment the unconfigured one', () => {
    expect(integrityVerifierFor('local')).toBe(localIntegrityVerifier);
    for (const env of ['staging', 'production', 'dev', 'demo']) {
      expect(integrityVerifierFor(env)).toBe(unconfiguredIntegrityVerifier);
    }
  });

  test('lockRemaining: 0 without a lockout policy, the seconds left with one, 503 when down', async () => {
    let now = START;
    const limiter = createMemoryRateLimiter(() => now);
    const rateLimits = await rateLimitsWith(
      [...SEEDED, { ...SEEDED[1]!, key: 'otp.verify.off', isActive: false }],
      limiter,
    );
    const { logger } = recordingLogger();
    const counter = createPolicyCounter(rateLimits, logger);
    expect(await counter.lockRemaining('otp.send', 's')).toBe(0);
    expect(await counter.lockRemaining('missing', 's')).toBe(0);
    expect(await counter.lockRemaining('otp.verify.off', 's')).toBe(0);
    expect(await counter.lockRemaining('otp.verify.sms', 's')).toBe(0);
    for (let i = 0; i < 4; i += 1) await counter.hit('otp.verify.sms', 's');
    now += 1_000;
    expect(await counter.lockRemaining('otp.verify.sms', 's')).toBe(1799);
    expect(counter.maxRequests('otp.verify.sms')).toBe(3);
    expect(counter.maxRequests('otp.verify.email')).toBe(5);
    expect(counter.maxRequests('otp.verify.off')).toBeNull();
    expect(counter.maxRequests('missing')).toBeNull();

    const down = createPolicyCounter(
      await rateLimitsWith(SEEDED, {
        consume: () => Promise.reject(new Error('down')),
        lockRemaining: () => Promise.reject(new Error('down')),
      }),
      logger,
    );
    expect(await down.lockRemaining('otp.send', 's')).toBe(0);
    expect((await problemOf(down.lockRemaining('login.account_ip', 's'))).code).toBe(
      'dependency_unavailable',
    );
  });

  test('a hit on a key with no row is skipped and logged as an error', async () => {
    const { logger, lines } = recordingLogger();
    const counter = createPolicyCounter(
      await rateLimitsWith(SEEDED, createMemoryRateLimiter()),
      logger,
    );
    expect(await counter.hit('missing', 's')).toEqual({ outcome: 'skipped' });
    expect(lines[0]?.level).toBe('error');
  });
});

describe('createCredentialCore wiring', () => {
  test('integrity goes through the verifier it is given, with the logger', async () => {
    const { logger, lines } = recordingLogger();
    // The integrity path touches neither the database nor Redis; the other paths are covered by
    // the integration test.
    const core = createCredentialCore({
      database: { db: {} } as unknown as Database,
      redis: {} as unknown as RedisClient,
      rateLimits: await rateLimitsWith(SEEDED, createMemoryRateLimiter()),
      breach: { isBreached: () => Promise.resolve(false) },
      integrity: localIntegrityVerifier,
      logger,
    });
    expect(Object.keys(core).sort()).toEqual(['integrity', 'lockout', 'newPassword', 'otp']);
    const verify = (token: string) => core.integrity({ platform: 'ios', token, nonce: 'n' });
    expect(await verify('local:meets_device')).toBe('meets_device');
    expect((await problemOf(verify('local:failed'))).code).toBe('integrity_failed');
    expect(await verify('junk')).toBe('unavailable');
    expect(lines.map((l) => l.level)).toEqual(['warn']);
  });
});

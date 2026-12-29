import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import { createLogger } from '../../platform/logger';
import {
  configurePasswordHashing,
  createHashLimiter,
  defaultHashPermits,
  dummyPasswordHash,
  hashPassword,
} from '../../platform/passwords';
import type { LockoutService } from './application/lockout-service';
import {
  createMemberSignIn,
  type PasswordAccount,
  type PasswordCheck,
  type SignInRepository,
} from './application/member-sign-in';
import type { OtpService } from './application/otp-service';

// Rule 4 (MOD-03-API-04): L1 does the same password work whether or not the address has a
// password to check. Every refusal below happens before any transaction, so no database is used.

const DUMMY = '$argon2id$dummy';
const STORED = '$argon2id$stored';

const account = (overrides: Partial<PasswordAccount> = {}): PasswordAccount => ({
  id: '0193b0a8-0000-7000-8000-000000000001',
  status: 'active',
  onboardingStep: 10,
  email: 'member@example.test',
  locale: 'en',
  passwordHash: STORED,
  mustChange: false,
  ...overrides,
});

/** `real`: the Argon2id check the API uses (P-1151), not the counting fake. */
const signInWith = (found: PasswordAccount | null, options: { real?: boolean } = {}) => {
  const checked: string[] = [];
  const fake: PasswordCheck = {
    verify: (password, hash) => {
      checked.push(hash);
      return Promise.resolve(hash === STORED && password === 'right');
    },
    dummyHash: () => Promise.resolve(DUMMY),
  };
  const attempts: (string | null)[] = [];
  /** P-1171: every read L1 makes before its password check, in order. */
  const reads: string[] = [];
  const repository = {
    accountByEmail: () => (reads.push('account'), Promise.resolve(found)),
    recordAttempt: (_tx: unknown, attempt: { failure: string | null }) => {
      attempts.push(attempt.failure);
      return Promise.resolve();
    },
  } as unknown as SignInRepository;
  const wrongPasswords: string[] = [];
  const lockout = {
    assertNotLocked: () => (reads.push('lockout'), Promise.resolve()),
    recordWrongPassword: (email: string) => (wrongPasswords.push(email), Promise.resolve(null)),
  } as unknown as LockoutService;
  const signIn = createMemberSignIn({
    database: {} as Database,
    deviceBans: { isBanned: () => (reads.push('device_ban'), Promise.resolve(false)) },
    repository,
    pending: {} as never,
    sessions: {} as never,
    otp: {} as OtpService,
    lockout,
    integrity: () => (reads.push('integrity'), Promise.resolve('unavailable')),
    senders: {},
    logger: createLogger('error'),
    ...(options.real ? {} : { passwords: fake }),
  });
  const login = (password: string, deviceId = 'install-id-0001') =>
    signIn.login({
      clientKind: 'app',
      email: 'member@example.test',
      password,
      deviceId,
      integrityToken: null,
      platform: 'ios',
      appVersion: null,
      ip: null,
    });
  return { login, checked, attempts, wrongPasswords, reads };
};

describe('L1 does one Argon2id check on every path (rule 4)', () => {
  test('an unknown address is checked against the dummy hash', async () => {
    const { login, checked, attempts } = signInWith(null);
    await expect(login('anything')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(checked).toEqual([DUMMY]);
    expect(attempts).toEqual(['invalid_credentials']);
  });

  test('a provider-only member is checked against the dummy hash', async () => {
    const { login, checked } = signInWith(account({ passwordHash: null }));
    await expect(login('anything')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(checked).toEqual([DUMMY]);
  });

  test('a wrong password is checked against the stored hash', async () => {
    const { login, checked } = signInWith(account());
    await expect(login('wrong')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(checked).toEqual([STORED]);
  });

  test('a right password that must change is refused after the same check (GAP-MOD03-48)', async () => {
    const { login, checked } = signInWith(account({ mustChange: true }));
    await expect(login('right')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(checked).toEqual([STORED]);
  });
});

describe('P-1151: a busy hash limiter refuses L1 the same for every address', () => {
  afterEach(() => configurePasswordHashing({ permits: defaultHashPermits() }));

  /** Every permit taken and no queue: the next check is refused at once. */
  const saturate = () => {
    const limiter = createHashLimiter({ permits: 1, queueFactor: 0 });
    configurePasswordHashing(limiter);
    let release!: () => void;
    const held = limiter.run('member', () => new Promise<void>((resolve) => (release = resolve)));
    return async () => {
      release();
      await held;
    };
  };

  test('503 with Retry-After for a member and an unknown address, no attempt row, no lockout count', async () => {
    // Made before the limiter fills, as main.ts makes the dummy hash before it listens.
    await dummyPasswordHash();
    const stored = await hashPassword('right');
    const answers = [];
    for (const found of [account({ passwordHash: stored }), null]) {
      const { login, attempts, wrongPasswords } = signInWith(found, { real: true });
      const release = saturate();
      const refusal = await login('wrong').catch((error: unknown) => error);
      await release();
      expect(refusal).toMatchObject({
        code: 'dependency_unavailable',
        status: 503,
        details: { retry_after_seconds: 2 },
      });
      expect(attempts).toEqual([]);
      expect(wrongPasswords).toEqual([]);
      answers.push(JSON.stringify(refusal));
    }
    // The same answer whether or not the address exists (rule 4).
    expect(answers[0]).toBe(answers[1]);

    // Positive control: with a free permit the wrong password is counted and recorded.
    const { login, attempts, wrongPasswords } = signInWith(account({ passwordHash: stored }), {
      real: true,
    });
    await expect(login('wrong')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(attempts).toEqual(['invalid_credentials']);
    expect(wrongPasswords).toEqual(['member@example.test']);
  });

  test('P-1171: a full limiter refuses L1 before any read, the same for every input', async () => {
    await dummyPasswordHash();
    const stored = await hashPassword('right');
    const answers = [];
    // A member, an unknown address, and a device id that would otherwise be a 422.
    const cases = [
      { found: account({ passwordHash: stored }), deviceId: 'install-id-0001' },
      { found: null, deviceId: 'install-id-0001' },
      { found: null, deviceId: 'not an install id' },
    ];
    for (const { found, deviceId } of cases) {
      const { login, attempts, wrongPasswords, reads } = signInWith(found, { real: true });
      const release = saturate();
      const refusal = await login('wrong', deviceId).catch((error: unknown) => error);
      await release();
      expect(refusal).toMatchObject({
        code: 'dependency_unavailable',
        status: 503,
        details: { retry_after_seconds: 2 },
      });
      expect(reads).toEqual([]);
      expect(attempts).toEqual([]);
      expect(wrongPasswords).toEqual([]);
      answers.push(JSON.stringify(refusal));
    }
    expect(new Set(answers).size).toBe(1);

    // Positive control: with a free permit L1 reads the ban list, the account, the integrity
    // verdict and the lockout before its check.
    const { login, reads } = signInWith(account({ passwordHash: stored }), { real: true });
    await expect(login('wrong')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(reads).toEqual(['device_ban', 'account', 'integrity', 'lockout']);
  });
});

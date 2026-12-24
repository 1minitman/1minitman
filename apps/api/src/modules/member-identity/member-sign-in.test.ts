import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import { createLogger } from '../../platform/logger';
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

const signInWith = (found: PasswordAccount | null) => {
  const checked: string[] = [];
  const passwords: PasswordCheck = {
    verify: (password, hash) => {
      checked.push(hash);
      return Promise.resolve(hash === STORED && password === 'right');
    },
    dummyHash: () => Promise.resolve(DUMMY),
  };
  const attempts: (string | null)[] = [];
  const repository = {
    accountByEmail: () => Promise.resolve(found),
    recordAttempt: (_tx: unknown, attempt: { failure: string | null }) => {
      attempts.push(attempt.failure);
      return Promise.resolve();
    },
  } as unknown as SignInRepository;
  const lockout = {
    assertNotLocked: () => Promise.resolve(),
    recordWrongPassword: () => Promise.resolve(null),
  } as unknown as LockoutService;
  const signIn = createMemberSignIn({
    database: {} as Database,
    deviceBans: { isBanned: () => Promise.resolve(false) },
    repository,
    pending: {} as never,
    sessions: {} as never,
    otp: {} as OtpService,
    lockout,
    integrity: () => Promise.resolve('unavailable'),
    senders: {},
    logger: createLogger('error'),
    passwords,
  });
  const login = (password: string) =>
    signIn.login({
      clientKind: 'app',
      email: 'member@example.test',
      password,
      deviceId: 'install-id-0001',
      integrityToken: null,
      platform: 'ios',
      appVersion: null,
      ip: null,
    });
  return { login, checked, attempts };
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

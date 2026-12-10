import type { Database } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import { createLogger } from '../../../platform/logger';
import type { OtpChallenge } from './credential-ports';
import type { OtpService } from './otp-service';
import { createPhoneSignIn, phoneStartNonce, phoneVerifyNonce } from './phone-sign-in';

// Unit: the parts of phone sign-in (MOD-03-API-07) the routes cannot reach. A decoy's code is
// never sent, so only a fake OTP core can hand one back as verified.

const decoy: OtpChallenge = {
  id: '00000000-0000-4000-8000-000000000001',
  purpose: 'phone_sign_in',
  channel: 'sms',
  userId: null,
  destinationHash: 'ab'.repeat(32),
  codeHash: 'x',
  expiresAt: new Date(),
  attempts: 0,
  maxAttempts: 3,
  sends: 1,
  lastSentAt: new Date(),
  lockedUntil: null,
  consumedAt: null,
  createdAt: new Date(),
};

const serviceWith = (calls: string[]) =>
  createPhoneSignIn({
    database: {} as Database,
    store: {
      accountByPhone: () => Promise.resolve(null),
      accountById: () => Promise.resolve(null),
    },
    otp: { verifyChallenge: () => Promise.resolve(decoy) } as unknown as OtpService,
    integrity: () => Promise.resolve('unavailable'),
    attempts: { recordAttempt: () => Promise.resolve() },
    signInMember: () => {
      calls.push('signInMember');
      return Promise.reject(new Error('must not be reached'));
    },
    sender: { send: () => Promise.resolve() },
    logger: createLogger('error'),
  });

const verifyInput = {
  challengeId: decoy.id,
  code: '123456',
  deviceId: 'device-unit-1',
  integrityToken: null,
  platform: 'android' as const,
  appVersion: null,
  ip: null,
};

describe('phone sign-in, unit (MOD-03-API-07)', () => {
  test('a decoy verified by a guessed code signs nobody in: 410, no sign-in step', async () => {
    const calls: string[] = [];
    const error = await serviceWith(calls)
      .verify(verifyInput)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemError);
    expect((error as ProblemError).code).toBe('code_expired');
    expect(calls).toEqual([]);
  });

  test('a malformed install id is a validation problem, before any check', async () => {
    const error = await serviceWith([])
      .verify({ ...verifyInput, deviceId: '' })
      .catch((e: unknown) => e);
    expect((error as ProblemError).code).toBe('validation');
  });

  test('the nonces bind the device to the number, and to the challenge', () => {
    expect(phoneStartNonce('d', '+2340000000001')).not.toBe(phoneStartNonce('d', '+2340000000002'));
    expect(phoneVerifyNonce('d', 'c1')).toMatch(/^[0-9a-f]{64}$/);
    expect(phoneVerifyNonce('d', 'c1')).not.toBe(phoneVerifyNonce('e', 'c1'));
  });
});

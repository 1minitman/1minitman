import type { Database } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import { createLogger } from '../../../platform/logger';
import type { OtpChallenge } from './credential-ports';
import type { OtpService } from './otp-service';
import {
  createPhoneSignIn,
  phoneStartNonce,
  phoneVerifyNonce,
  type PhoneAccount,
  type PhoneSignInDeps,
} from './phone-sign-in';
import type { SimSwapSignal } from './sim-swap';
import { createSmsGate, type SmsLimiter } from './sms-gate';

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
    deviceBans: { isBanned: () => Promise.resolve(false) },
    store: {
      accountByPhone: () => Promise.resolve(null),
      accountById: () => Promise.resolve(null),
      markSimSwap: () => Promise.reject(new Error('must not be reached')),
    },
    otp: { verifyChallenge: () => Promise.resolve(decoy) } as unknown as OtpService,
    integrity: () => Promise.resolve('unavailable'),
    attempts: { recordAttempt: () => Promise.resolve() },
    signInMember: () => {
      calls.push('signInMember');
      return Promise.reject(new Error('must not be reached'));
    },
    sender: { send: () => Promise.resolve() },
    appEnv: 'local',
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
  clientKind: 'app' as const,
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

  describe('the SIM-swap signal at start (rule 15; GAP-MOD03-77)', () => {
    const account: PhoneAccount = {
      id: '00000000-0000-4000-8000-000000000002',
      status: 'active',
      onboardingStep: 10,
      locale: 'en',
      e164: '+2340000000001',
    };
    const startInput = {
      e164: account.e164,
      deviceId: 'device-unit-2',
      integrityToken: null,
      platform: 'android' as const,
      ip: null,
    };
    /** A start whose every step is recorded in `calls`, in order. */
    const startWith = (calls: string[], extra: Partial<PhoneSignInDeps>) =>
      createPhoneSignIn({
        database: {} as Database,
        deviceBans: { isBanned: () => Promise.resolve(false) },
        store: {
          accountByPhone: () => {
            calls.push('lookup');
            return Promise.resolve(account);
          },
          accountById: () => Promise.resolve(null),
          markSimSwap: (memberId, e164) => {
            calls.push(`mark ${memberId} ${e164}`);
            return Promise.resolve();
          },
        },
        otp: {
          issue: () => {
            calls.push('issue');
            return Promise.resolve({
              challengeId: 'c1',
              code: '123456',
              hint: '•••• 0001',
              resendAt: new Date(),
              expiresAt: new Date(),
            });
          },
        } as unknown as OtpService,
        integrity: () => {
          calls.push('integrity');
          return Promise.resolve('unavailable');
        },
        attempts: { recordAttempt: () => Promise.resolve() },
        signInMember: () => Promise.reject(new Error('must not be reached')),
        sender: {
          send: (input) => {
            calls.push(`send ${input.to}`);
            return Promise.resolve();
          },
        },
        appEnv: 'local',
        logger: createLogger('error'),
        ...extra,
      });
    const signal = (answer: boolean | Error, calls: string[]): SimSwapSignal => ({
      vendor: 'test-vendor',
      recentSwap: (e164) => {
        calls.push(`ask ${e164}`);
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    test('off: nothing is asked and the code leaves before start answers', async () => {
      const calls: string[] = [];
      await startWith(calls, {}).start(startInput);
      expect(calls).toEqual(['integrity', 'lookup', 'issue', `send ${account.e164}`]);
    });

    test('no swap: asked, then sent', async () => {
      const calls: string[] = [];
      await startWith(calls, { simSwap: signal(false, calls) }).start(startInput);
      await settle();
      expect(calls.slice(3)).toEqual([`ask ${account.e164}`, `send ${account.e164}`]);
    });

    test('a recent swap: the number is turned off and no code is sent', async () => {
      const calls: string[] = [];
      const sent = await startWith(calls, { simSwap: signal(true, calls) }).start(startInput);
      expect(sent.challengeId).toBe('c1');
      await settle();
      expect(calls.slice(3)).toEqual([`ask ${account.e164}`, `mark ${account.id} ${account.e164}`]);
    });

    test('a signal that fails: nothing is marked and no code is sent', async () => {
      const calls: string[] = [];
      await startWith(calls, { simSwap: signal(new Error('down'), calls) }).start(startInput);
      await settle();
      expect(calls.slice(3)).toEqual([`ask ${account.e164}`]);
    });

    test('production without a vendor: 404 feature_disabled before integrity, lookup or issue', async () => {
      for (const simSwap of [undefined, { ...signal(true, []), vendor: null }]) {
        const calls: string[] = [];
        const service = startWith(calls, { appEnv: 'production', ...(simSwap ? { simSwap } : {}) });
        for (const run of [() => service.start(startInput), () => service.verify(verifyInput)]) {
          const error = await run().catch((e: unknown) => e);
          expect((error as ProblemError).code).toBe('feature_disabled');
        }
        expect(calls).toEqual([]);
        // GET /v1/config says so before a number is typed (GAP-MOD03-99).
        expect(service.offered).toBe(false);
      }
    });

    test('offered: a sender and no block; without a sender every start is a 503, so it is not', async () => {
      expect(startWith([], {}).offered).toBe(true);
      expect(startWith([], { appEnv: 'production', simSwap: signal(false, []) }).offered).toBe(
        true,
      );
      // No SMS sender wired (GAP-MOD03-36), outside production too: not offered, and start says why.
      for (const appEnv of ['local', 'staging']) {
        const unwired = startWith([], { appEnv, sender: undefined } as Partial<PhoneSignInDeps>);
        expect(unwired.offered).toBe(false);
        const error = await unwired.start(startInput).catch((e: unknown) => e);
        expect((error as ProblemError).code).toBe('dependency_unavailable');
      }
    });

    /** P-1051: a gate on the allow-list `allowed`, whose caps answer `answer`; counts in `calls`. */
    const gateWith = (
      calls: string[],
      allowed: string[],
      answer: Awaited<ReturnType<SmsLimiter>> = { outcome: 'allowed' },
      notices?: string[],
    ) =>
      createSmsGate({
        ...(notices
          ? {
              capReached: (cap: { policy: string; subject: string }) => {
                notices.push(`${cap.policy} ${cap.subject}`);
                return Promise.resolve();
              },
            }
          : {}),
        countryOf: (e164) => Promise.resolve(e164.startsWith('+234') ? 'NG' : 'GB'),
        allowedCountries: () => Promise.resolve(allowed),
        limit: (policy, subject) => {
          calls.push(`count ${policy} ${subject}`);
          return Promise.resolve(answer);
        },
      });

    test('P-1051: a number outside sms.allowed_countries is refused 422 not_allowed before lookup or issue', async () => {
      const calls: string[] = [];
      const error = await startWith(calls, { smsGate: gateWith(calls, ['GB']) })
        .start(startInput)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProblemError);
      expect((error as ProblemError).code).toBe('validation');
      expect(JSON.stringify((error as ProblemError).details)).toContain('not_allowed');
      await settle();
      expect(calls).toEqual(['integrity']);
    });

    test('P-1051: an allowed number counts sms.country and sms.global, then the code leaves', async () => {
      const calls: string[] = [];
      await startWith(calls, { smsGate: gateWith(calls, ['NG']) }).start(startInput);
      await settle();
      expect(calls).toEqual([
        'integrity',
        'lookup',
        'issue',
        'count sms.country NG',
        'count sms.global all',
        `send ${account.e164}`,
      ]);
    });

    test('P-1051: over an SMS cap, or with the limiter down and failing closed, start answers as ever and no code leaves', async () => {
      for (const answer of [
        { outcome: 'limited', retryAfterSeconds: 60 },
        { outcome: 'unavailable', refuse: true },
      ] as const) {
        const calls: string[] = [];
        const sent = await startWith(calls, { smsGate: gateWith(calls, ['NG'], answer) }).start(
          startInput,
        );
        expect(sent.challengeId).toBe('c1');
        await settle();
        expect(calls).toEqual(['integrity', 'lookup', 'issue', 'count sms.country NG']);
      }
    });

    test('P-1051: a reached cap raises one ops notice a window; start answers as ever and sends nothing', async () => {
      const notices: string[] = [];
      const calls: string[] = [];
      const gate = gateWith(calls, ['NG'], { outcome: 'limited', retryAfterSeconds: 60 }, notices);
      const service = startWith(calls, { smsGate: gate });
      const first = await service.start(startInput);
      const second = await service.start(startInput);
      await settle();
      expect([first.challengeId, second.challengeId]).toEqual(['c1', 'c1']);
      expect(calls.filter((c) => c.startsWith('send'))).toEqual([]);
      expect(notices).toEqual(['sms.country NG']);
    });

    test('production with a vendor starts as anywhere else', async () => {
      const calls: string[] = [];
      await startWith(calls, { appEnv: 'production', simSwap: signal(false, calls) }).start(
        startInput,
      );
      await settle();
      expect(calls).toEqual([
        'integrity',
        'lookup',
        'issue',
        `ask ${account.e164}`,
        `send ${account.e164}`,
      ]);
    });
  });
});

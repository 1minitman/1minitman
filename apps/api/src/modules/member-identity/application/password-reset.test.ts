import { describe, expect, test } from 'bun:test';
import {
  createPasswordReset,
  RESET_START_FLOOR_MS,
  type PasswordResetDeps,
  type ResetAccount,
} from './password-reset';

// P-1051 (TRX-827): a reset start answers after the same least time whether or not the address
// has an account (rule 4). The clock and the wait are the test's own: the proof is which wait each
// path awaits and for how long, never a measured time.

const MEMBER: ResetAccount = {
  userId: '0190a000-0000-7000-8000-0000000000aa',
  status: 'active',
  locale: 'en',
};
const SEND_MS = 40;

const harness = (account: ResetAccount | null, floor: number | null = 300) => {
  let clock = 1_000_000;
  const waits: number[] = [];
  const steps: string[] = [];
  const deps: PasswordResetDeps = {
    otp: {
      issue: () => {
        steps.push('issue');
        return Promise.resolve({
          challengeId: 'c1',
          code: '123456',
          hint: 'a•••@example.test',
          resendAt: new Date(),
          expiresAt: new Date(),
        });
      },
      verify: () => Promise.reject(new Error('not here')),
    } as unknown as PasswordResetDeps['otp'],
    store: {
      findAccount: () => Promise.resolve(account),
      recordRequest: () => {
        steps.push('record');
        return Promise.resolve('r1');
      },
      resetForChallenge: () => Promise.resolve(null),
      complete: () => Promise.resolve(false),
    },
    tokens: {} as PasswordResetDeps['tokens'],
    newPassword: () => Promise.resolve('hash'),
    otpTtlMinutes: () => Promise.resolve(10),
    // The email's own work takes time on the member's path only.
    sender: {
      send: () => {
        steps.push('send');
        clock += SEND_MS;
        return Promise.resolve();
      },
    },
    ...(floor === null ? {} : { startFloorMs: floor }),
    now: () => clock,
    sleep: (ms) => {
      steps.push('wait');
      waits.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  };
  const started = clock;
  return {
    reset: createPasswordReset(deps),
    waits,
    steps,
    elapsed: () => clock - started,
  };
};

describe('password reset start: the same time to answer for every address (P-1051)', () => {
  test('an unknown address awaits the same wait, to the same floor, as a member whose code is mailed', async () => {
    const member = harness(MEMBER);
    await member.reset.start({ email: 'member@example.test', ip: null });
    const unknown = harness(null);
    await unknown.reset.start({ email: 'nobody@example.test', ip: null });

    expect(member.steps).toEqual(['issue', 'record', 'send', 'wait']);
    expect(unknown.steps).toEqual(['issue', 'record', 'wait']);
    // Each waits out the rest of the floor: the member less, by the email's own time.
    expect(member.waits).toEqual([300 - SEND_MS]);
    expect(unknown.waits).toEqual([300]);
    expect(member.elapsed()).toBe(unknown.elapsed());
  });

  test('without a floor (test fakes) nothing waits; the app sets RESET_START_FLOOR_MS', async () => {
    const none = harness(null, null);
    await none.reset.start({ email: 'nobody@example.test', ip: null });
    expect(none.waits).toEqual([]);
    expect(RESET_START_FLOOR_MS).toBeGreaterThan(0);
  });

  test('a start slower than the floor is not held further', async () => {
    const slow = harness(MEMBER, SEND_MS - 10);
    await slow.reset.start({ email: 'member@example.test', ip: null });
    expect(slow.waits).toEqual([]);
  });
});

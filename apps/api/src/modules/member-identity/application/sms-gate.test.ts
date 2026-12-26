import { describe, expect, test } from 'bun:test';
import { createSmsGate, type SmsCapReached, type SmsCount, type SmsLimiter } from './sms-gate';

// P-1051 (TRX-827; coordinator, 26 Dec 2026): a reached SMS cap raises one ops notice per cap,
// subject and window start, and the answer to the send is the same with or without it.

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 26, 10, 0, 0);

const limited: Awaited<ReturnType<SmsLimiter>> = {
  outcome: 'limited',
  retryAfterSeconds: 60,
  policy: { windowSeconds: 86_400 },
};

const harness = (
  answer: (policy: string) => Awaited<ReturnType<SmsLimiter>>,
  capReached?: (cap: SmsCapReached) => Promise<void>,
) => {
  let clock = T0;
  const gate = createSmsGate({
    countryOf: () => Promise.resolve('NG'),
    allowedCountries: () => Promise.resolve(['NG']),
    limit: (policy) => Promise.resolve(answer(policy)),
    ...(capReached ? { capReached } : {}),
    now: () => clock,
  });
  return {
    gate,
    later: (ms: number) => {
      clock += ms;
    },
  };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the SMS gate: an ops notice when a cap is reached (P-1051)', () => {
  test('the first reach raises one notice; a second reach in the same window raises none', async () => {
    const notices: SmsCapReached[] = [];
    const { gate } = harness(
      (policy) => (policy === 'sms.global' ? limited : { outcome: 'allowed' }),
      (cap) => (notices.push(cap), Promise.resolve()),
    );
    expect(await gate.tryCount('NG')).toEqual({ outcome: 'limited', retryAfterSeconds: 60 });
    expect(await gate.tryCount('NG')).toEqual({ outcome: 'limited', retryAfterSeconds: 60 });
    await settle();
    expect(notices).toEqual([
      { policy: 'sms.global', subject: 'all', windowStart: new Date(Math.floor(T0 / DAY) * DAY) },
    ]);
  });

  test('a new window, or another country, raises its own notice', async () => {
    const notices: string[] = [];
    const { gate, later } = harness(
      (policy) => (policy === 'sms.country' ? limited : { outcome: 'allowed' }),
      (cap) => (
        notices.push(`${cap.policy} ${cap.subject} ${cap.windowStart.toISOString()}`),
        Promise.resolve()
      ),
    );
    await gate.tryCount('NG');
    await gate.tryCount('GH');
    later(DAY);
    await gate.tryCount('NG');
    await settle();
    expect(notices).toEqual([
      'sms.country NG 2026-12-26T00:00:00.000Z',
      'sms.country GH 2026-12-26T00:00:00.000Z',
      'sms.country NG 2026-12-27T00:00:00.000Z',
    ]);
  });

  test('the answer is unchanged and never waits on the notice, even one that hangs or fails', async () => {
    const plain = harness(() => limited);
    const hanging = harness(
      () => limited,
      () => new Promise<void>(() => {}),
    );
    const failing = harness(
      () => limited,
      () => Promise.reject(new Error('down')),
    );
    const expected: SmsCount = { outcome: 'limited', retryAfterSeconds: 60 };
    expect(await plain.gate.tryCount('NG')).toEqual(expected);
    expect(await hanging.gate.tryCount('NG')).toEqual(expected);
    expect(await failing.gate.tryCount('NG')).toEqual(expected);
    const refused = await hanging.gate.count('NG').catch((e: unknown) => e);
    expect((refused as { code?: string }).code).toBe('rate_limited');
  });

  test('a send under both caps raises nothing', async () => {
    const notices: SmsCapReached[] = [];
    const { gate } = harness(
      () => ({ outcome: 'allowed' }),
      (cap) => (notices.push(cap), Promise.resolve()),
    );
    expect(await gate.tryCount('NG')).toEqual({ outcome: 'allowed' });
    await settle();
    expect(notices).toEqual([]);
  });
});

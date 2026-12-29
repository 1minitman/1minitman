import type { Outbox } from './outbox';
import { SIGN_OUT_FLUSH_MS, flushBeforeSignOut } from './sign-out-flush';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));

// P-1184 (TRX-958; survey N8): before sign-out, one bounded send, and how many are left.

const fakeBox = (queued: number, flush: () => Promise<unknown>) => {
  let left = queued;
  const box = {
    pending: () => Array.from({ length: left }, (_, i) => ({ id: `item-${i}` })),
    flush: jest.fn(async () => {
      await flush();
      left = 0;
    }),
  };
  return box as unknown as Outbox & { flush: jest.Mock };
};

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('flushBeforeSignOut', () => {
  it('nothing queued: no send', async () => {
    const box = fakeBox(0, async () => undefined);
    await expect(flushBeforeSignOut({ box, online: () => true })).resolves.toBe(0);
    expect(box.flush).not.toHaveBeenCalled();
  });

  it('online: what is queued is sent before sign-out', async () => {
    const box = fakeBox(3, async () => undefined);
    await expect(flushBeforeSignOut({ box, online: () => true })).resolves.toBe(0);
    expect(box.flush).toHaveBeenCalledTimes(1);
  });

  it(`a send still going after ${SIGN_OUT_FLUSH_MS / 1000} s: sign-out goes on with what is left`, async () => {
    const box = fakeBox(2, () => new Promise(() => undefined));
    const done = flushBeforeSignOut({ box, online: () => true });
    await jest.advanceTimersByTimeAsync(SIGN_OUT_FLUSH_MS - 1);
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toBe(2);
  });

  it('offline: no send is tried, and everything queued is left', async () => {
    const box = fakeBox(4, async () => undefined);
    await expect(flushBeforeSignOut({ box, online: () => false })).resolves.toBe(4);
    expect(box.flush).not.toHaveBeenCalled();
  });

  it('a send that fails leaves its items, and does not throw', async () => {
    const box = fakeBox(1, async () => Promise.reject(new Error('down')));
    await expect(flushBeforeSignOut({ box, online: () => true })).resolves.toBe(1);
  });
});

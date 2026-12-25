import NetInfo from '@react-native-community/netinfo';
import { AppState, type AppStateStatus } from 'react-native';
import { createMMKV } from 'react-native-mmkv';
import { useSessionStore } from '@/stores/session';
import { useNetworkStore } from './network';
import { clientError, errorFromResponse } from './errors';
import { createOutbox, type FlushResult, type Outbox } from './outbox';
import { REQUEST_POLICY } from './policy';
import { reportError } from './sentry';
import { createKv } from './storage/kv';
import { BACK_ONLINE_MS, recheckConnection, useBannerStore, watchReconnect } from './reconnect';

// The outbox reports through Sentry, whose module Jest cannot load.
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
const banner = () => useBannerStore.getState().banner;
const goOnline = (online: boolean | null) => useNetworkStore.setState({ online });
const result = (visibleSent: number): FlushResult => ({
  sent: visibleSent,
  visibleSent,
  dropped: 0,
  left: 0,
  retryAt: null,
});

/**
 * An outbox that only sends: it keeps the count of what it sent, as the real one does, and has
 * no runs of its own to tell about.
 */
const around = (flush: () => Promise<FlushResult>): Outbox => {
  let total = 0;
  return {
    flush: async () => {
      const done = await flush();
      total += done.visibleSent;
      return done;
    },
    visibleSent: () => total,
    onRun: () => () => {},
  } as unknown as Outbox;
};
const fakeOutbox = (visibleSent = 0) => {
  const flush = jest.fn(async () => result(visibleSent));
  return { outbox: around(flush), flush };
};
/** Lets the flush promise settle. */
const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

/** What the watcher registered with the phone for "the app came to the front". */
let appStateChanged: (status: AppStateStatus) => void = () => {};
const removeAppState = jest.fn();
const leftBehind = (left: number): FlushResult => ({
  sent: 0,
  visibleSent: 0,
  dropped: 0,
  left,
  retryAt: null,
});

let stop: () => void = () => {};
beforeEach(() => {
  jest.useFakeTimers();
  removeAppState.mockClear();
  jest.mocked(reportError).mockClear();
  useSessionStore.setState({ accessToken: null });
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    appStateChanged = listener as (status: AppStateStatus) => void;
    return { remove: removeAppState } as unknown as ReturnType<typeof AppState.addEventListener>;
  });
  goOnline(null);
  useBannerStore.setState({ banner: { status: 'hidden' } });
});
afterEach(() => {
  stop();
  stop = () => {};
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('watchReconnect', () => {
  it('shows nothing before the phone has said whether it is connected', () => {
    const { outbox, flush } = fakeOutbox();
    stop = watchReconnect(outbox);
    expect(banner()).toEqual({ status: 'hidden' });
    expect(flush).not.toHaveBeenCalled();
  });

  it('sends what waited from the last session at start, without a banner', async () => {
    const { outbox, flush } = fakeOutbox(2);
    stop = watchReconnect(outbox);
    goOnline(true);
    await settle();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(banner()).toEqual({ status: 'hidden' });
  });

  it('sends the outbox when it starts on a phone that is already online', async () => {
    goOnline(true);
    const { outbox, flush } = fakeOutbox();
    stop = watchReconnect(outbox);
    await settle();
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('shows Offline, then Back online with the number sent, then hides after the toast time', async () => {
    const { outbox, flush } = fakeOutbox(2);
    stop = watchReconnect(outbox);
    goOnline(true);
    await settle();

    goOnline(false);
    expect(banner()).toEqual({ status: 'offline' });

    goOnline(true);
    await settle();
    expect(flush).toHaveBeenCalledTimes(2);
    expect(banner()).toEqual({ status: 'backOnline', sent: 2 });

    jest.advanceTimersByTime(BACK_ONLINE_MS - 1);
    expect(banner().status).toBe('backOnline');
    jest.advanceTimersByTime(1);
    expect(banner()).toEqual({ status: 'hidden' });
  });

  it('goes straight back to Offline if the connection drops again, and does not hide it later', async () => {
    const { outbox } = fakeOutbox();
    stop = watchReconnect(outbox);
    goOnline(false);
    goOnline(true);
    await settle();
    expect(banner().status).toBe('backOnline');

    goOnline(false);
    jest.advanceTimersByTime(BACK_ONLINE_MS);
    expect(banner()).toEqual({ status: 'offline' });
  });

  it('does not say Back online when the connection is gone again before the sending ends', async () => {
    let finish: (value: FlushResult) => void = () => {};
    const flush = jest.fn(() => new Promise<FlushResult>((resolve) => (finish = resolve)));
    stop = watchReconnect(around(flush));
    goOnline(false);
    goOnline(true);
    goOnline(false);
    finish(result(1));
    await settle();
    expect(banner()).toEqual({ status: 'offline' });
  });

  it('never hides the offline banner while offline: two returns sharing one sending leave one timer, not two', async () => {
    let finish: (value: FlushResult) => void = () => {};
    const flush = jest.fn(() => new Promise<FlushResult>((resolve) => (finish = resolve)));
    stop = watchReconnect(around(flush));

    goOnline(false);
    goOnline(true);
    goOnline(false);
    goOnline(true);
    finish(result(1));
    await settle();
    expect(banner()).toEqual({ status: 'backOnline', sent: 1 });

    goOnline(false);
    jest.advanceTimersByTime(BACK_ONLINE_MS * 2);
    expect(banner()).toEqual({ status: 'offline' });
  });

  it('sends again when the app comes to the front, but not while offline', async () => {
    const { outbox, flush } = fakeOutbox();
    stop = watchReconnect(outbox);
    goOnline(true);
    await settle();
    expect(flush).toHaveBeenCalledTimes(1);

    appStateChanged('background');
    appStateChanged('active');
    await settle();
    expect(flush).toHaveBeenCalledTimes(2);

    goOnline(false);
    appStateChanged('active');
    await settle();
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it('sends again when a session token arrives (sign-in or refresh), not when it is removed', async () => {
    const { outbox, flush } = fakeOutbox();
    stop = watchReconnect(outbox);
    goOnline(true);
    await settle();

    useSessionStore.getState().setAccessToken('token-one');
    await settle();
    expect(flush).toHaveBeenCalledTimes(2);
    useSessionStore.getState().setAccessToken('token-two');
    await settle();
    expect(flush).toHaveBeenCalledTimes(3);
    useSessionStore.getState().clear();
    await settle();
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it('tries again after a wait when items are left, and gives up after the policy number of tries', async () => {
    const flush = jest.fn(async () => leftBehind(2));
    stop = watchReconnect(around(flush));
    goOnline(true);
    await settle();
    expect(flush).toHaveBeenCalledTimes(1);

    for (let tries = 2; tries <= REQUEST_POLICY.maxTries; tries += 1) {
      jest.advanceTimersByTime(REQUEST_POLICY.maxDelayMs);
      await settle();
      expect(flush).toHaveBeenCalledTimes(tries);
    }
    jest.advanceTimersByTime(REQUEST_POLICY.maxDelayMs * 4);
    await settle();
    expect(flush).toHaveBeenCalledTimes(REQUEST_POLICY.maxTries);
  });

  // GAP-MOD00-77, with the real outbox: the watcher starts with the app, before the modules.
  it('sends what was queued last session once its module registers, without losing it at start-up', async () => {
    const storage = createKv(createMMKV({ id: `reconnect-test-${Math.random()}` }));
    const outbox = createOutbox({ storage });
    outbox.setMember('usr_test');
    const queued = outbox.enqueue('test.late', { target: 'a' });

    stop = watchReconnect(outbox);
    goOnline(true);
    await jest.advanceTimersByTimeAsync(0);
    // The first send found no sender for the kind: the item is still there, and nothing is reported.
    expect(outbox.pending()).toEqual([queued]);

    const send = jest.fn(async () => {});
    outbox.registerSender('test.late', { send });
    // Registering sends it at once (GAP-MOD00-79): no wait for the watcher's next try.
    await jest.advanceTimersByTimeAsync(0);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(queued);
    expect(outbox.pending()).toEqual([]);
    expect(reportError).not.toHaveBeenCalled();
  });

  // P-1013 (TRX-789): a rate-limited item is sent again at its Retry-After, even after a send a
  // screen started (which plans no retry of its own), and nothing else waits behind it.
  it('sends a rate-limited item again at its Retry-After, whoever started the run', async () => {
    const storage = createKv(createMMKV({ id: `reconnect-test-${Math.random()}` }));
    const outbox = createOutbox({ storage });
    outbox.setMember('usr_test');
    const limited = errorFromResponse(
      429,
      {
        type: 'tag:1minitman.com,2026:problem:rate_limited',
        title: 'Title',
        status: 429,
        instance: '/v1/support/tickets',
        request_id: 'req_12345678',
        reason: 'rate_limited',
        retry_after_seconds: 40,
      },
      null,
    );
    const send = jest.fn<Promise<void>, []>().mockRejectedValueOnce(limited).mockResolvedValue();
    outbox.registerSender('test.support', { send });
    const other = jest.fn(async () => {});
    outbox.registerSender('test.reaction', { send: other });
    stop = watchReconnect(outbox);
    goOnline(true);
    await jest.advanceTimersByTimeAsync(0);

    outbox.enqueue('test.support', { body: 'hello' });
    outbox.enqueue('test.reaction', { target: 'a' });
    // The screen's own send: the support message is rate-limited, the reaction still goes.
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, left: 1 });
    expect(other).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(39_000);
    expect(send).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(outbox.pending()).toEqual([]);
  });

  // GAP-MOD00-80, with the real outbox: the banner shows the outbox's own count.
  it('counts in "Back online" what a registration-started send sent, while the banner shows', async () => {
    const storage = createKv(createMMKV({ id: `reconnect-test-${Math.random()}` }));
    const outbox = createOutbox({ storage });
    outbox.setMember('usr_test');
    outbox.registerSender('test.reaction', { send: async () => {}, visible: true });
    stop = watchReconnect(outbox);
    goOnline(true);
    await jest.advanceTimersByTimeAsync(0);

    // Sent before the connection was lost: never part of a later "Back online".
    outbox.enqueue('test.reaction', { target: 'before' });
    await outbox.flush();

    goOnline(false);
    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.enqueue('test.late', { target: 'b' });
    outbox.enqueue('test.late', { target: 'c' });
    goOnline(true);
    await jest.advanceTimersByTimeAsync(0);
    // The watcher's send took 'a' and stopped at the kind with no sender.
    expect(banner()).toEqual({ status: 'backOnline', sent: 1 });

    outbox.registerSender('test.late', { send: async () => {}, visible: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(banner()).toEqual({ status: 'backOnline', sent: 3 });

    // A run that sends nothing more leaves the banner as it is, and it still hides on time.
    await outbox.flush();
    expect(banner()).toEqual({ status: 'backOnline', sent: 3 });
    await jest.advanceTimersByTimeAsync(BACK_ONLINE_MS);
    expect(banner()).toEqual({ status: 'hidden' });

    // With the banner gone, a later send changes nothing on screen.
    outbox.enqueue('test.reaction', { target: 'd' });
    await outbox.flush();
    expect(banner()).toEqual({ status: 'hidden' });
  });

  it('counts in the next "Back online" what was sent on a return too short to show one', async () => {
    // An outbox whose count moves as items go out, before the run that sends them has ended.
    let total = 0;
    let release: (done: FlushResult) => void = () => {};
    const flush = jest
      .fn<Promise<FlushResult>, []>()
      .mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
      .mockImplementation(async () => {
        total += 1;
        return result(1);
      });
    const outbox = { flush, visibleSent: () => total, onRun: () => () => {} } as unknown as Outbox;
    stop = watchReconnect(outbox);
    goOnline(false);

    // Back for a moment: two go out, but the connection is gone again before the sending ends.
    goOnline(true);
    total += 2;
    goOnline(false);
    release(result(2));
    await settle();
    expect(banner()).toEqual({ status: 'offline' });

    goOnline(true);
    await settle();
    expect(banner()).toEqual({ status: 'backOnline', sent: 3 });

    // Once shown, the count starts again at the next loss of connection.
    goOnline(false);
    goOnline(true);
    await settle();
    expect(banner()).toEqual({ status: 'backOnline', sent: 1 });
  });

  it('counts what really went out when the sending fails part-way in the storage', async () => {
    const real = createKv(createMMKV({ id: `reconnect-test-${Math.random()}` }));
    let failing = false;
    const outbox = createOutbox({
      storage: {
        ...real,
        get: ((key: Parameters<typeof real.get>[0]) => {
          if (failing) throw new Error('storage gone');
          return real.get(key);
        }) as typeof real.get,
      },
    });
    outbox.setMember('usr_test');
    let sends = 0;
    outbox.registerSender('test.reaction', {
      // The first item goes out and is recorded; the storage fails while the second is sent.
      send: async () => {
        sends += 1;
        if (sends === 2) failing = true;
      },
      visible: true,
    });
    stop = watchReconnect(outbox);
    goOnline(false);
    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.enqueue('test.reaction', { target: 'b' });

    goOnline(true);
    await jest.advanceTimersByTimeAsync(0);

    expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'storage gone' }));
    expect(banner()).toEqual({ status: 'backOnline', sent: 1 });
  });

  it('tries again for what a send the outbox started by itself left behind', async () => {
    const storage = createKv(createMMKV({ id: `reconnect-test-${Math.random()}` }));
    const outbox = createOutbox({ storage });
    outbox.setMember('usr_test');
    outbox.enqueue('test.late', { target: 'a' });
    stop = watchReconnect(outbox);
    goOnline(true);
    // The watcher's own tries all find the item held; let them run out.
    await jest.advanceTimersByTimeAsync(REQUEST_POLICY.maxDelayMs * REQUEST_POLICY.maxTries);

    const send = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(clientError('no_connection'))
      .mockResolvedValue(undefined);
    outbox.registerSender('test.late', { send });
    await jest.advanceTimersByTimeAsync(0);
    // The registration-started send failed on the connection; the item is kept.
    expect(send).toHaveBeenCalledTimes(1);
    expect(outbox.pending()).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(REQUEST_POLICY.maxDelayMs);
    expect(send).toHaveBeenCalledTimes(2);
    expect(outbox.pending()).toEqual([]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it('stops trying again once nothing is left', async () => {
    const flush = jest.fn<Promise<FlushResult>, []>().mockResolvedValueOnce(leftBehind(1));
    flush.mockResolvedValue(leftBehind(0));
    stop = watchReconnect(around(flush));
    goOnline(true);
    await settle();
    jest.advanceTimersByTime(REQUEST_POLICY.maxDelayMs);
    await settle();
    jest.advanceTimersByTime(REQUEST_POLICY.maxDelayMs * 4);
    await settle();
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it('drops the planned retry when the connection goes', async () => {
    const flush = jest.fn(async () => leftBehind(1));
    stop = watchReconnect(around(flush));
    goOnline(true);
    await settle();
    goOnline(false);
    jest.advanceTimersByTime(REQUEST_POLICY.maxDelayMs * 4);
    await settle();
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('reports a sending that fails outright (storage) instead of leaving it unhandled, from every trigger', async () => {
    const failure = new Error('disk full');
    const flush = jest.fn(() => Promise.reject(failure));
    stop = watchReconnect(around(flush));

    goOnline(false);
    goOnline(true);
    await settle();
    appStateChanged('active');
    await settle();
    useSessionStore.getState().setAccessToken('token');
    await settle();

    expect(flush).toHaveBeenCalledTimes(3);
    expect(reportError).toHaveBeenCalledTimes(3);
    expect(reportError).toHaveBeenLastCalledWith(failure);
    // The connection is back all the same: the banner says so, claims nothing sent, and
    // nothing is retried.
    expect(banner()).toEqual({ status: 'backOnline', sent: 0 });
    jest.advanceTimersByTime(REQUEST_POLICY.maxDelayMs * 4);
    await settle();
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it('changes nothing once stopped, and lets go of everything it listened to', async () => {
    const { outbox, flush } = fakeOutbox();
    watchReconnect(outbox)();
    goOnline(false);
    goOnline(true);
    appStateChanged('active');
    useSessionStore.getState().setAccessToken('token');
    await settle();
    expect(flush).not.toHaveBeenCalled();
    expect(banner()).toEqual({ status: 'hidden' });
    expect(removeAppState).toHaveBeenCalledTimes(1);
  });
});

describe('recheckConnection', () => {
  it('asks the phone afresh and records the answer', async () => {
    type NetState = Awaited<ReturnType<typeof NetInfo.refresh>>;
    jest
      .mocked(NetInfo.refresh)
      .mockResolvedValue({ isConnected: false, isInternetReachable: false } as NetState);
    goOnline(true);
    await recheckConnection();
    expect(useNetworkStore.getState().online).toBe(false);
  });
});

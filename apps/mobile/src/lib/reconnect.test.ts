import NetInfo from '@react-native-community/netinfo';
import { AppState, type AppStateStatus } from 'react-native';
import { useSessionStore } from '@/stores/session';
import { useNetworkStore } from './network';
import type { FlushResult, Outbox } from './outbox';
import { REQUEST_POLICY } from './policy';
import { reportError } from './sentry';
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
});

const fakeOutbox = (visibleSent = 0) => {
  const flush = jest.fn(async () => result(visibleSent));
  return { outbox: { flush } as unknown as Outbox, flush };
};
/** Lets the flush promise settle. */
const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

/** What the watcher registered with the phone for "the app came to the front". */
let appStateChanged: (status: AppStateStatus) => void = () => {};
const removeAppState = jest.fn();
const leftBehind = (left: number): FlushResult => ({ sent: 0, visibleSent: 0, dropped: 0, left });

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
    stop = watchReconnect({ flush } as unknown as Outbox);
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
    stop = watchReconnect({ flush } as unknown as Outbox);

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
    stop = watchReconnect({ flush } as unknown as Outbox);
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

  it('stops trying again once nothing is left', async () => {
    const flush = jest.fn<Promise<FlushResult>, []>().mockResolvedValueOnce(leftBehind(1));
    flush.mockResolvedValue(leftBehind(0));
    stop = watchReconnect({ flush } as unknown as Outbox);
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
    stop = watchReconnect({ flush } as unknown as Outbox);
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
    stop = watchReconnect({ flush } as unknown as Outbox);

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

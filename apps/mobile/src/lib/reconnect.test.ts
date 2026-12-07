import NetInfo from '@react-native-community/netinfo';
import { useNetworkStore } from './network';
import type { FlushResult, Outbox } from './outbox';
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

let stop: () => void = () => {};
beforeEach(() => {
  jest.useFakeTimers();
  goOnline(null);
  useBannerStore.setState({ banner: { status: 'hidden' } });
});
afterEach(() => {
  stop();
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

  it('changes nothing once stopped', async () => {
    const { outbox, flush } = fakeOutbox();
    watchReconnect(outbox)();
    goOnline(false);
    goOnline(true);
    await settle();
    expect(flush).not.toHaveBeenCalled();
    expect(banner()).toEqual({ status: 'hidden' });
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

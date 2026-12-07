import NetInfo from '@react-native-community/netinfo';
import { onlineManager } from '@tanstack/react-query';
import { isOnline, useNetworkStore, watchNetwork } from './network';

describe('isOnline', () => {
  it.each([
    [{ isConnected: true, isInternetReachable: true }, true],
    // The OS is still checking: not offline until it says so.
    [{ isConnected: true, isInternetReachable: null }, true],
    // Joined to Wi-Fi that has no internet behind it.
    [{ isConnected: true, isInternetReachable: false }, false],
    [{ isConnected: false, isInternetReachable: false }, false],
    [{ isConnected: null, isInternetReachable: null }, false],
  ])('%j → %s', (state, expected) => {
    expect(isOnline(state)).toBe(expected);
  });
});

describe('watchNetwork', () => {
  it('is unknown until NetInfo answers, then follows it and pauses requests when offline', () => {
    const stop = jest.fn();
    let listener: Parameters<typeof NetInfo.addEventListener>[0] | undefined;
    jest.mocked(NetInfo.addEventListener).mockImplementation((handler) => {
      listener = handler;
      return stop;
    });
    const setOnline = jest.spyOn(onlineManager, 'setOnline');
    type State = Parameters<NonNullable<typeof listener>>[0];

    expect(useNetworkStore.getState().online).toBeNull();

    const unsubscribe = watchNetwork();
    listener?.({ isConnected: false, isInternetReachable: false } as State);
    expect(useNetworkStore.getState().online).toBe(false);
    expect(setOnline).toHaveBeenLastCalledWith(false);

    listener?.({ isConnected: true, isInternetReachable: true } as State);
    expect(useNetworkStore.getState().online).toBe(true);
    expect(setOnline).toHaveBeenLastCalledWith(true);

    unsubscribe();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

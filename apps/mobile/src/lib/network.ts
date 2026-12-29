import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';
import { onlineManager } from '@tanstack/react-query';
import { create } from 'zustand';

/**
 * Whether the device can reach the internet, from NetInfo. `null` until the first answer, so
 * nothing claims "offline" before it is known. The ES5 banner and the A0·E screen read this;
 * TanStack Query pauses requests while it is false and resumes them when it turns true.
 */
interface NetworkState {
  online: boolean | null;
  /**
   * NetInfo's connection type (`wifi`, `cellular`, …); null until known. A change while online is
   * a new connection, which the socket checks (P-1165).
   */
  type: string | null;
}

export const useNetworkStore = create<NetworkState>()(() => ({ online: null, type: null }));

/**
 * Connected to a network that is not known to be without internet. `isInternetReachable` is
 * null while the OS is still checking: that counts as online, so a slow check never shows the
 * offline state by mistake.
 */
export const isOnline = (state: Pick<NetInfoState, 'isConnected' | 'isInternetReachable'>) =>
  state.isConnected === true && state.isInternetReachable !== false;

/** Starts listening. Call once, when the app starts; returns the function that stops it. */
export const watchNetwork = (): (() => void) =>
  NetInfo.addEventListener((state) => {
    const online = isOnline(state);
    useNetworkStore.setState({ online, type: state.type });
    onlineManager.setOnline(online);
  });

export const useIsOnline = () => useNetworkStore((state) => state.online);

import { duration } from '@1minitman/tokens';
import NetInfo from '@react-native-community/netinfo';
import { create } from 'zustand';
import { isOnline, useNetworkStore } from './network';
import { outbox as appOutbox, type Outbox } from './outbox';

/**
 * What the network banner (ES5) shows. `offline` while the phone has no connection; `backOnline`
 * for a short while after it returns, with how many of the member's queued actions were sent.
 */
export type BannerState =
  { status: 'hidden' } | { status: 'offline' } | { status: 'backOnline'; sent: number };

export const useBannerStore = create<{ banner: BannerState }>()(() => ({
  banner: { status: 'hidden' },
}));

/**
 * How long "Back online" stays. No source gives a time; the toast token is used
 * (GAP-MOD00-59, decided by the coordinator).
 */
export const BACK_ONLINE_MS = duration['undo-toast'];

/**
 * Follows the connection: shows the banner, and sends the outbox when the connection is there.
 * Call once when the app starts; returns the function that stops it.
 */
export const watchReconnect = (outbox: Outbox = appOutbox): (() => void) => {
  let hide: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const show = (banner: BannerState) => {
    if (!stopped) useBannerStore.setState({ banner });
  };

  const onChange = (online: boolean | null, before: boolean | null) => {
    if (online === before || online === null) return;
    clearTimeout(hide);
    if (!online) {
      show({ status: 'offline' });
      return;
    }
    // Online. Send what waited; say so only if the member saw the offline banner first.
    const wasOffline = before === false;
    void outbox.flush().then((result) => {
      if (!wasOffline || useNetworkStore.getState().online !== true) return;
      show({ status: 'backOnline', sent: result.visibleSent });
      hide = setTimeout(() => show({ status: 'hidden' }), BACK_ONLINE_MS);
    });
  };

  const unsubscribe = useNetworkStore.subscribe((state, previous) =>
    onChange(state.online, previous.online),
  );
  onChange(useNetworkStore.getState().online, null);

  return () => {
    stopped = true;
    clearTimeout(hide);
    unsubscribe();
  };
};

/** The banner's Retry: asks the phone again now instead of waiting for it to notice. */
export const recheckConnection = async (): Promise<void> => {
  const state = await NetInfo.refresh();
  useNetworkStore.setState({ online: isOnline(state) });
};

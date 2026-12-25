import { duration } from '@1minitman/tokens';
import NetInfo from '@react-native-community/netinfo';
import { AppState } from 'react-native';
import { create } from 'zustand';
import { useSessionStore } from '@/stores/session';
import { isOnline, useNetworkStore } from './network';
import { outbox as appOutbox, type FlushResult, type Outbox } from './outbox';
import { REQUEST_POLICY } from './policy';
import { retryDelay } from './query-client';
import { reportError } from './sentry';

/**
 * What the network banner (ES5) shows. `offline` while the phone has no connection; `backOnline`
 * for a short while after it returns, with how many of the member's queued actions were sent
 * since it returned, whoever started the send (the outbox's own count, GAP-MOD00-80).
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
 * Follows the connection: shows the banner, and sends the outbox when there is a reason to
 * think it will go through: the connection came back, the app came to the front, a session
 * token arrived (sign-in or refresh), and a few times after a run that left items behind,
 * including a run the outbox started by itself.
 * Call once when the app starts; returns the function that stops it.
 */
export const watchReconnect = (outbox: Outbox = appOutbox): (() => void) => {
  let hide: ReturnType<typeof setTimeout> | undefined;
  let again: ReturnType<typeof setTimeout> | undefined;
  /** P-1013 (TRX-789): the send planned for when a rate-limited item may go again. */
  let later: ReturnType<typeof setTimeout> | undefined;
  let laterAt: number | null = null;
  let stopped = false;
  /** Counts connection changes, so an answer that belongs to an older one is ignored. */
  let change = 0;
  /**
   * The outbox's count of visible items sent, read when the connection was lost. It is not read
   * again while a count is still owed: the connection came back and went before "Back online"
   * could show, so what was sent then belongs to the next time it shows.
   */
  let sentBefore = 0;
  let owed = false;
  const show = (banner: BannerState) => {
    if (!stopped) useBannerStore.setState({ banner });
  };
  const online = () => useNetworkStore.getState().online === true;

  /** Sends the outbox; if items are left, tries again after a wait, `maxTries` times in all. */
  const send = async (attempt = 0): Promise<FlushResult | null> => {
    clearTimeout(again);
    if (stopped || !online()) return null;
    let result: FlushResult;
    try {
      result = await outbox.flush();
    } catch (thrown) {
      // The device's storage failed part-way. Nothing here can mend it; it is said, not lost.
      // The connection is still back, so the banner is told that nothing was sent.
      reportError(thrown);
      return { sent: 0, visibleSent: 0, dropped: 0, left: 0, retryAt: null };
    }
    planRetry(result, attempt);
    return result;
  };
  const planRetry = (result: FlushResult, attempt: number) => {
    if (stopped || result.left === 0 || !online()) return;
    if (attempt >= REQUEST_POLICY.maxTries - 1) return;
    clearTimeout(again);
    again = setTimeout(() => void send(attempt + 1), retryDelay(attempt));
  };

  /**
   * P-1013 (TRX-789): a run that passed over a rate-limited item says when it may go; the app
   * sends again then, whoever started the run (a screen's own send included), so the item never
   * waits for an unrelated event. An earlier plan is kept if it comes first.
   */
  const planLater = (retryAt: number | null) => {
    if (stopped || retryAt === null || (laterAt !== null && laterAt <= retryAt)) return;
    clearTimeout(later);
    laterAt = retryAt;
    later = setTimeout(
      () => {
        laterAt = null;
        void send();
      },
      Math.max(0, retryAt - Date.now()),
    );
  };

  const stopRuns = outbox.onRun((result, selfStarted) => {
    planLater(result.retryAt);
    // A run the outbox started by itself has nobody else to try again for what it left.
    if (selfStarted) planRetry(result, 0);
    // While "Back online" shows, it counts everything sent since the connection came back.
    const { banner } = useBannerStore.getState();
    if (banner.status !== 'backOnline') return;
    const sent = outbox.visibleSent() - sentBefore;
    if (sent !== banner.sent) show({ status: 'backOnline', sent });
  });

  const onChange = (isOnline: boolean | null, before: boolean | null) => {
    if (isOnline === before || isOnline === null) return;
    const mine = ++change;
    clearTimeout(hide);
    if (!isOnline) {
      if (!owed) sentBefore = outbox.visibleSent();
      owed = true;
      clearTimeout(again);
      show({ status: 'offline' });
      return;
    }
    // Online. Send what waited; say so only if the member saw the offline banner first.
    const wasOffline = before === false;
    void send().then((result) => {
      // The connection changed again while this ran: the newer change owns the banner.
      if (result === null || mine !== change || !wasOffline) return;
      owed = false;
      show({ status: 'backOnline', sent: outbox.visibleSent() - sentBefore });
      clearTimeout(hide);
      hide = setTimeout(() => show({ status: 'hidden' }), BACK_ONLINE_MS);
    });
  };

  const stopNetwork = useNetworkStore.subscribe((state, previous) =>
    onChange(state.online, previous.online),
  );
  const focus = AppState.addEventListener('change', (status) => {
    if (status === 'active') void send();
  });
  const stopSession = useSessionStore.subscribe((state, previous) => {
    if (state.accessToken !== null && state.accessToken !== previous.accessToken) void send();
  });
  onChange(useNetworkStore.getState().online, null);

  return () => {
    stopped = true;
    clearTimeout(hide);
    clearTimeout(again);
    clearTimeout(later);
    stopNetwork();
    stopRuns();
    focus.remove();
    stopSession();
  };
};

/** The banner's Retry: asks the phone again now instead of waiting for it to notice. */
export const recheckConnection = async (): Promise<void> => {
  const state = await NetInfo.refresh();
  useNetworkStore.setState({ online: isOnline(state) });
};

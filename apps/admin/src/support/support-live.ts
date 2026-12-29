import { useQuery, type QueryClient } from '@tanstack/react-query';
import { meQuery } from '../lib/session';
import { useStreamConnected } from '../lib/stream-state';
import { SUPPORT_STREAM_EVENTS, supportLiveFor, supportRefreshOf } from '../lib/support';

// P-1217 (TRX-991; GAP-MOD14-61): the inbox and an open ticket read again on the admin stream's
// support events (P-1202) instead of a timer. They stop polling only while the stream is live and
// the admin holds the inbox's permissions globally (`supportLiveFor`); anyone else polls as before.
// A page still reads again when the tab comes back into focus.

/**
 * Passes the stream's support events to the inbox's reads (one stream per tab, session watch).
 * Each time the stream (re)connects, the inbox and any open ticket read once: events sent while it
 * was down are not replayed, and the timers stop once it is live again (review of #1157).
 */
export const listenForSupport = (
  source: Pick<EventSource, 'addEventListener'>,
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
) => {
  source.addEventListener('open', () => {
    void queryClient.invalidateQueries({ queryKey: ['support', 'queue'] });
    void queryClient.invalidateQueries({ queryKey: ['support', 'ticket'] });
  });
  for (const type of SUPPORT_STREAM_EVENTS) {
    source.addEventListener(type, (event) => {
      const refresh = supportRefreshOf(type, (event as MessageEvent<string>).data);
      if (!refresh) return;
      void queryClient.invalidateQueries({ queryKey: ['support', 'queue'] });
      if (refresh.ticketId) {
        void queryClient.invalidateQueries({ queryKey: ['support', 'ticket', refresh.ticketId] });
      }
    });
  }
};

/** Whether the inbox is live for this admin in this tab now. */
export const useSupportLive = (): boolean => {
  const connected = useStreamConnected();
  const me = useQuery(meQuery);
  return connected && supportLiveFor(me.data?.permissions);
};

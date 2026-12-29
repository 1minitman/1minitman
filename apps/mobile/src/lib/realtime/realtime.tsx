import { MEMBER_WS_PATH } from '@1minitman/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { create } from 'zustand';
import { useSessionStore } from '@/stores/session';
import { session } from '../auth/session';
import { env } from '../env';
import { useNetworkStore } from '../network';
import { ENTITLEMENTS_KEY } from '../profile';
import { resyncLive } from '../query-families';
import { reportError } from '../sentry';
import { STANDING_KEY } from '../standing';
import {
  createSocketClient,
  socketUrl,
  type SocketClient,
  type SocketPorts,
  type SocketState,
} from './socket-client';

/**
 * The app's one socket (P-0810) and what the screens read from it. While it is not open, the
 * screens' queries poll every `REALTIME_POLL_MS` (`useRealtimePoll`); TanStack Query already
 * stops polling in the background (`focusManager`, `lib/query-client`).
 */

/** How often a screen polls while the socket is down. A config key is GAP-MOD08-60. */
export const REALTIME_POLL_MS = 15_000;

export const useRealtimeStore = create<{ state: SocketState }>()(() => ({ state: 'idle' }));

/** A query's `refetchInterval` from the socket's state: off while open, else the poll. */
export const pollWhileDown = (state: SocketState): number | false =>
  state === 'open' ? false : REALTIME_POLL_MS;

export const useRealtimePoll = (): number | false =>
  pollWhileDown(useRealtimeStore((s) => s.state));

export const realtimePorts = (): SocketPorts => ({
  url: socketUrl(env.apiUrl, MEMBER_WS_PATH),
  connect: (url) => new WebSocket(url) as unknown as ReturnType<SocketPorts['connect']>,
  accessToken: () => useSessionStore.getState().accessToken,
  accessTokenExpiresAt: () => useSessionStore.getState().accessTokenExpiresAt,
  refresh: () => session.refreshAccessToken(),
  // 4003: the server revoked this session; sign out as a refused refresh would.
  signOut: () => void session.signOut(),
  online: () => useNetworkStore.getState().online !== false,
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  random: Math.random,
  report: reportError,
  onState: (state) => useRealtimeStore.setState({ state }),
});

let client: SocketClient | null = null;
/** The app's socket, made on first use. */
export const realtime = (): SocketClient => {
  client ??= createSocketClient(realtimePorts());
  return client;
};

/**
 * Keeps the socket in step with the app (mounted in the signed-in layout): open while signed in
 * and in front, closed in the background and on sign-out, retried when the network is back.
 * After a gap every query is invalidated (only the mounted ones refetch); a sanction or an
 * entitlement change refetches the standing and the entitlements.
 */
export const RealtimeProvider = ({
  children,
  socket = realtime(),
}: {
  children: ReactNode;
  socket?: SocketClient;
}) => {
  const queryClient = useQueryClient();
  const signedIn = useSessionStore((s) => s.accessToken !== null);

  useEffect(() => {
    if (!signedIn) {
      socket.stop();
      return;
    }
    // Only the background closes it: iOS reports `inactive` for a moment (Control Center, a call
    // banner), which is no reason to drop the socket.
    if (AppState.currentState === 'background') socket.pause();
    else socket.start();
    const app = AppState.addEventListener('change', (next) => {
      if (next === 'active') socket.resume();
      else if (next === 'background') socket.pause();
    });
    // P-1165: a new connection while online (Wi-Fi to cellular) is a change too: the socket may
    // be dead without a close.
    const network = useNetworkStore.subscribe((now, before) => {
      const online = now.online !== false;
      if (now.online !== before.online) socket.networkChanged(online);
      else if (online && before.type !== null && now.type !== before.type) {
        socket.networkChanged(online, true);
      }
    });
    const offs = [
      // P-1102: after a gap, the socket's reads once; not every query in the cache.
      socket.bus.on('resync', () => void resyncLive(queryClient)),
      socket.bus.on('account.restricted', () => {
        void queryClient.invalidateQueries({ queryKey: STANDING_KEY });
        void queryClient.invalidateQueries({ queryKey: ENTITLEMENTS_KEY });
      }),
      socket.bus.on('entitlements.changed', () => {
        void queryClient.invalidateQueries({ queryKey: ENTITLEMENTS_KEY });
      }),
    ];
    return () => {
      app.remove();
      network();
      for (const off of offs) off();
      socket.stop();
    };
  }, [signedIn, socket, queryClient]);

  return children;
};

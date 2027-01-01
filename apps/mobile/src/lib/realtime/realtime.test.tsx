import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react-native';
import { AppState, Text, type AppStateStatus } from 'react-native';
import { useSessionStore } from '@/stores/session';
import { useNetworkStore } from '../network';
import { ENTITLEMENTS_KEY } from '../profile';
import { STANDING_KEY } from '../standing';
import { createEventBus } from './event-bus';
import { useConfigStore } from '../config';
import {
  pollWhileDown,
  REALTIME_POLL_MS,
  RealtimeProvider,
  useRealtimePoll,
  useRealtimeStore,
} from './realtime';
import type { SocketClient } from './socket-client';

// P-0810: the provider keeps the socket in step with the app; the socket itself is a stand-in.
jest.mock('../auth/session', () => ({
  session: { refreshAccessToken: jest.fn(), signOut: jest.fn() },
}));
jest.mock('../sentry', () => ({ reportError: jest.fn() }));

const fakeSocket = () => {
  const bus = createEventBus();
  return {
    bus,
    state: jest.fn(() => 'idle' as const),
    start: jest.fn(),
    pause: jest.fn(),
    resume: jest.fn(),
    stop: jest.fn(),
    networkChanged: jest.fn(),
    send: jest.fn(),
    notify: jest.fn(),
  } satisfies SocketClient;
};

let appListener: ((state: AppStateStatus) => void) | null = null;
beforeEach(() => {
  appListener = null;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    appListener = listener as (state: AppStateStatus) => void;
    return { remove: jest.fn() } as never;
  });
  useNetworkStore.setState({ online: true });
  useSessionStore.getState().setAccessToken('access-1', null);
});
afterEach(() => useSessionStore.getState().clear());

const show = async (socket: SocketClient, client = new QueryClient()) => {
  await render(
    <QueryClientProvider client={client}>
      <RealtimeProvider socket={socket}>
        <Text>child</Text>
      </RealtimeProvider>
    </QueryClientProvider>,
  );
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  return client;
};

test('signed in and in front: started; background pauses, front resumes; offline and back reach it', async () => {
  const socket = fakeSocket();
  await show(socket);
  expect(socket.start).toHaveBeenCalledTimes(1);
  await act(async () => appListener?.('inactive'));
  expect(socket.pause).not.toHaveBeenCalled();
  await act(async () => appListener?.('background'));
  expect(socket.pause).toHaveBeenCalledTimes(1);
  await act(async () => appListener?.('active'));
  expect(socket.resume).toHaveBeenCalledTimes(1);
  await act(async () => useNetworkStore.setState({ online: false }));
  await act(async () => useNetworkStore.setState({ online: true }));
  expect(socket.networkChanged.mock.calls).toEqual([[false], [true]]);
});

test('P-1165: a new connection while online reaches it as a switch; the first known type does not', async () => {
  const socket = fakeSocket();
  useNetworkStore.setState({ online: true, type: null });
  await show(socket);
  await act(async () => useNetworkStore.setState({ type: 'wifi' }));
  expect(socket.networkChanged).not.toHaveBeenCalled();
  await act(async () => useNetworkStore.setState({ type: 'cellular' }));
  expect(socket.networkChanged.mock.calls).toEqual([[true, true]]);
  // Offline then back on another connection: the online change says it all, once.
  await act(async () => useNetworkStore.setState({ online: false, type: 'none' }));
  await act(async () => useNetworkStore.setState({ online: true, type: 'wifi' }));
  expect(socket.networkChanged.mock.calls).toEqual([[true, true], [false], [true]]);
});

test('signing out stops it; signed out, it never starts', async () => {
  const socket = fakeSocket();
  await show(socket);
  await act(async () => useSessionStore.getState().clear());
  expect(socket.stop).toHaveBeenCalled();
  const other = fakeSocket();
  await show(other);
  expect(other.start).not.toHaveBeenCalled();
});

test('resync refetches; a sanction refetches the standing and entitlements', async () => {
  const socket = fakeSocket();
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  await show(socket, client);
  client.setQueryData(['chats', 'conversations'], []);
  client.setQueryData(['me', 'settings'], {});
  client.setQueryData(['discovery', 'deck', 'for-you'], []);
  await act(async () => socket.bus.emit('resync', undefined));
  // P-1102: the socket's reads, not the member's settings or the deck.
  expect(client.getQueryState(['chats', 'conversations'])?.isInvalidated).toBe(true);
  expect(client.getQueryState(['me', 'settings'])?.isInvalidated).toBe(false);
  expect(client.getQueryState(['discovery', 'deck', 'for-you'])?.isInvalidated).toBe(false);
  invalidate.mockClear();
  await act(async () => socket.bus.emit('account.restricted', { status: 'restricted' }));
  expect(invalidate.mock.calls).toEqual([
    [{ queryKey: STANDING_KEY }],
    [{ queryKey: ENTITLEMENTS_KEY }],
  ]);
  invalidate.mockClear();
  await act(async () => socket.bus.emit('entitlements.changed', {}));
  expect(invalidate.mock.calls).toEqual([[{ queryKey: ENTITLEMENTS_KEY }]]);
});

test('screens poll every 15 s while the socket is not open, and not while it is', () => {
  expect(REALTIME_POLL_MS).toBe(15_000);
  expect(pollWhileDown('open')).toBe(false);
  for (const state of ['idle', 'connecting', 'authenticating', 'backoff', 'paused'] as const) {
    expect(pollWhileDown(state)).toBe(15_000);
  }
});

describe('the poll interval from realtime.poll_seconds (P-1408, GAP-MOD08-60)', () => {
  const Poll = () => <Text testID="poll">{String(useRealtimePoll())}</Text>;
  const shown = async () => (await render(<Poll />)).getByTestId('poll').props.children;

  afterEach(() => {
    useConfigStore.setState({ config: null });
    useRealtimeStore.setState({ state: 'idle' });
  });

  test('the key, in seconds, while the socket is down; nothing while it is open', async () => {
    useConfigStore.setState({ config: { config: { 'realtime.poll_seconds': 30 } } as never });
    useRealtimeStore.setState({ state: 'backoff' });
    expect(await shown()).toBe('30000');
    useRealtimeStore.setState({ state: 'open' });
    expect(await shown()).toBe('false');
  });

  test('15 s when the key is absent, or not a whole number from 5 to 120', async () => {
    useRealtimeStore.setState({ state: 'backoff' });
    expect(await shown()).toBe('15000');
    for (const value of [2, 600, 7.5, '30', null]) {
      useConfigStore.setState({ config: { config: { 'realtime.poll_seconds': value } } as never });
      expect(await shown()).toBe('15000');
    }
  });
});

test('the bus: handlers by type, unsubscribe, and one throwing handler does not stop the rest', () => {
  const failed = jest.fn();
  const bus = createEventBus(failed);
  const a = jest.fn(() => {
    throw new Error('boom');
  });
  const b = jest.fn();
  const off = bus.on('message.new', a);
  bus.on('message.new', b);
  bus.emit('message.new', { x: 1 }, 'c1');
  expect(b).toHaveBeenCalledWith({ x: 1 }, 'c1');
  expect(failed).toHaveBeenCalledTimes(1);
  off();
  bus.emit('message.new', {});
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).toHaveBeenCalledTimes(2);
});

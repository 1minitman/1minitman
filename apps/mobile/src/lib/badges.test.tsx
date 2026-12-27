import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { badgeText, BADGE_EVENTS, chatsCount, useUnread } from './badges';
import { createEventBus } from './realtime/event-bus';
import { FRESH_ME_MS, settingsCalls } from './settings';

// The tab badges' counts (P-0945): what a badge says, and /me read again on the socket's events.
const mockBus = createEventBus();
jest.mock('./realtime/realtime', () => ({ realtime: () => ({ bus: mockBus }) }));
jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('./settings', () => ({
  ...jest.requireActual('./settings'),
  settingsCalls: { me: jest.fn() },
}));
const me = jest.mocked(settingsCalls.me);
const unread = (over = {}) => ({ chats: 1, likes: 2, activity: 3, requests: 4, ...over });

test('a badge: nothing at zero or unknown, the number to 99, then 99+', () => {
  expect(badgeText(undefined)).toBeUndefined();
  expect(badgeText(0)).toBeUndefined();
  expect(badgeText(1)).toBe('1');
  expect(badgeText(99)).toBe('99');
  expect(badgeText(100)).toBe('99+');
});

test("the Chats count is conversations plus waiting Direct Specs; activity isn't in it", () => {
  expect(chatsCount(undefined)).toBe(0);
  expect(chatsCount(unread())).toBe(5);
});

test('the events are the ones that change these counts (pinned: a missing one goes stale)', () => {
  expect([...BADGE_EVENTS].sort()).toEqual(
    [
      'conversation.closed',
      'intro.decided',
      'match.created',
      'maybe.created',
      'message.deleted',
      'message.new',
      'read.updated',
      'request.new',
      'request.updated',
    ].sort(),
  );
});

test('the counts are read again on each event that changes them', async () => {
  me.mockResolvedValue({ unread: unread() } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = await renderHook(() => useUnread(), { wrapper });
  // The first read resolves on its own schedule: wait for it rather than one tick.
  await waitFor(() => expect(result.current).toEqual(unread()));
  for (const [i, event] of BADGE_EVENTS.entries()) {
    me.mockResolvedValue({ unread: unread({ chats: 10 + i }) } as never);
    await act(async () => mockBus.emit(event, {}));
    await waitFor(() => expect(result.current?.chats).toBe(10 + i));
  }
  expect(me).toHaveBeenCalledTimes(BADGE_EVENTS.length + 1);
});

test('once unmounted, an event touches nothing (the listeners are removed)', async () => {
  me.mockResolvedValue({ unread: unread() } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result, unmount } = await renderHook(() => useUnread(), { wrapper });
  await waitFor(() => expect(result.current).toEqual(unread()));
  // A left-over listener would still invalidate (an unmounted query just would not refetch).
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  await unmount();
  for (const event of BADGE_EVENTS) await act(async () => mockBus.emit(event, {}));
  expect(invalidate).not.toHaveBeenCalled();
});

test('the /v1/me the session just read is used, not fetched again, while it is fresh (P-1101)', async () => {
  me.mockResolvedValue({ unread: unread({ chats: 99 }) } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['me'], { unread: unread() }, { updatedAt: Date.now() });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = await renderHook(() => useUnread(), { wrapper });
  expect(result.current).toEqual(unread());
  expect(me).not.toHaveBeenCalled();
  expect(FRESH_ME_MS).toBe(30_000);
});

test('an event reads /v1/me again and leaves the reads under it alone (P-1102)', async () => {
  me.mockResolvedValue({ unread: unread() } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['me', 'settings'], { kept: true });
  client.setQueryData(['me', 'entitlements'], { kept: true });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = await renderHook(() => useUnread(), { wrapper });
  await waitFor(() => expect(result.current).toEqual(unread()));
  for (const event of BADGE_EVENTS) await act(async () => mockBus.emit(event, {}));
  expect(client.getQueryState(['me', 'settings'])?.isInvalidated).toBe(false);
  expect(client.getQueryState(['me', 'entitlements'])?.isInvalidated).toBe(false);
});

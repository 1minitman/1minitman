import {
  focusManager,
  QueryClient,
  QueryClientProvider,
  useQueries,
  type QueryKey,
} from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { CONVERSATIONS_KEY, FRESH_MATCHES_KEY } from './chats';
import { CONFIG_QUERY_KEY } from './config';
import { deckKey, OFFERED_TABS } from './discovery';
import { GROUPS_KEY } from './groups';
import { LIKES_SUMMARY_KEY } from './likes';
import { ENTITLEMENTS_KEY } from './profile';
import { createQueryClient } from './query-client';
import { familyOf, FRESH_FOR_MS, refreshStanding, resyncLive } from './query-families';
import { requestsKey } from './requests';
import { ME_KEY, SETTINGS_KEY } from './settings';
import { STANDING_KEY } from './standing';
import { threadKey } from './thread';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./realtime/realtime', () => ({
  realtime: () => ({ bus: { on: () => () => undefined } }),
}));
jest.mock('./auth/session', () => ({
  session: { refreshAccessToken: jest.fn() },
  unsignedApi: { GET: jest.fn() },
}));

// P-1102 (TRX-876; survey P-1097 items 4a and 4b): request counts for an unlock and a chat event.

let clock = 1_000_000;
beforeEach(() => {
  clock = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  jest.restoreAllMocks();
  focusManager.setFocused(undefined);
});

test('each read the app makes falls in the family meant for it', () => {
  expect(familyOf(ME_KEY)).toBe('live');
  expect(familyOf(ENTITLEMENTS_KEY)).toBe('live');
  expect(familyOf(STANDING_KEY)).toBe('live');
  expect(familyOf(CONVERSATIONS_KEY)).toBe('live');
  expect(familyOf(FRESH_MATCHES_KEY)).toBe('live');
  expect(familyOf(threadKey('c1'))).toBe('live');
  expect(familyOf(requestsKey('pending'))).toBe('live');
  expect(familyOf(GROUPS_KEY)).toBe('live');
  expect(familyOf(LIKES_SUMMARY_KEY)).toBe('live');
  expect(familyOf(['support', 'tickets'])).toBe('live');
  expect(familyOf(SETTINGS_KEY)).toBe('own');
  expect(familyOf(['me', 'export'])).toBe('other');
  expect(familyOf(['options', 'industries'])).toBe('reference');
  expect(familyOf(CONFIG_QUERY_KEY)).toBe('config');
  expect(familyOf(['billing', 'history'])).toBe('billing');
  for (const tab of OFFERED_TABS) expect(familyOf(deckKey(tab))).toBe('deck');
  expect(familyOf(['discovery', 'spec', 'u1'])).toBe('other');
  expect(FRESH_FOR_MS).toEqual({
    live: 30_000,
    own: 300_000,
    reference: 600_000,
    config: 60_000,
    billing: 60_000,
    deck: 300_000,
    other: 30_000,
  });
});

/** The reads the survey counts once every tab has been visited (P-1097, 4a): 13 keys. */
const TABS_VISITED: readonly QueryKey[] = [
  CONFIG_QUERY_KEY,
  ME_KEY,
  SETTINGS_KEY,
  ENTITLEMENTS_KEY,
  deckKey(OFFERED_TABS[0]),
  CONVERSATIONS_KEY,
  FRESH_MATCHES_KEY,
  requestsKey('pending'),
  requestsKey('filtered'),
  [...GROUPS_KEY, 'mine'],
  [...GROUPS_KEY, 'discover'],
  ['likes', 'received'],
  LIKES_SUMMARY_KEY,
];

const mountAll = async (client: QueryClient, keys: readonly QueryKey[] = TABS_VISITED) => {
  const fetched: string[] = [];
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = await renderHook(
    () =>
      useQueries({
        queries: keys.map((queryKey) => ({
          queryKey,
          queryFn: () => {
            fetched.push(JSON.stringify(queryKey));
            return Promise.resolve(fetched.length);
          },
        })),
      }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.every((q) => q.isSuccess)).toBe(true));
  fetched.length = 0;
  return { fetched, result };
};

/** An unlock after `awayMs`: the app comes to the front, then the reopened socket resyncs. */
const unlock = async (awayMs: number, resync: () => Promise<unknown>) => {
  await act(async () => focusManager.setFocused(false));
  clock += awayMs;
  await act(async () => focusManager.setFocused(true));
  await act(async () => {
    await resync();
  });
};

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

test('an unlock: before, two rounds of every read (26); now, one round of what can have changed', async () => {
  // Before P-1102: no staleTime, and `resync` invalidated everything.
  const before = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const old = await mountAll(before);
  await unlock(2 * 60_000, () => before.invalidateQueries());
  await settle();
  expect(old.fetched).toHaveLength(26);

  // Now, after two minutes away: the socket's 10 reads once (resync), and config (a minute).
  const after = createQueryClient();
  const now = await mountAll(after);
  await unlock(2 * 60_000, () => resyncLive(after));
  await settle();
  expect(now.fetched.sort()).toEqual(
    [
      CONFIG_QUERY_KEY,
      ME_KEY,
      ENTITLEMENTS_KEY,
      CONVERSATIONS_KEY,
      FRESH_MATCHES_KEY,
      requestsKey('pending'),
      requestsKey('filtered'),
      [...GROUPS_KEY, 'mine'],
      [...GROUPS_KEY, 'discover'],
      ['likes', 'received'],
      LIKES_SUMMARY_KEY,
    ]
      .map((key) => JSON.stringify(key))
      .sort(),
  );

  // After ten minutes away, settings too (five minutes): 12. The deck still is not refetched.
  now.fetched.length = 0;
  await unlock(10 * 60_000, () => resyncLive(after));
  await settle();
  expect(now.fetched).toHaveLength(12);
  expect(now.fetched).toContain(JSON.stringify(SETTINGS_KEY));
});

test('an unlock does not reshuffle the deck: its cards are not fetched again, however long away', async () => {
  const client = createQueryClient();
  const { fetched, result } = await mountAll(client, [deckKey(OFFERED_TABS[0]), ME_KEY]);
  const cards = result.current[0]!.data;
  await unlock(60 * 60_000, () => resyncLive(client));
  await settle();
  expect(fetched).toEqual([JSON.stringify(ME_KEY)]);
  expect(result.current[0]!.data).toBe(cards);
});

test('a chat event: before, /me and every read under it (4); now, /me alone', async () => {
  const mounted = [ME_KEY, SETTINGS_KEY, ENTITLEMENTS_KEY, STANDING_KEY];
  const before = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const old = await mountAll(before, mounted);
  await act(async () => {
    await before.invalidateQueries({ queryKey: ME_KEY });
  });
  await settle();
  expect(old.fetched).toHaveLength(4);

  const after = createQueryClient();
  const now = await mountAll(after, mounted);
  // What `useUnread` does for each of BADGE_EVENTS (`badges.ts`).
  await act(async () => {
    await after.invalidateQueries({ queryKey: ME_KEY, exact: true });
  });
  await settle();
  expect(now.fetched).toEqual([JSON.stringify(ME_KEY)]);
});

test('a standing refusal (403 suspended, 409 deletion_state) refetches status and entitlements at once, however fresh (X4)', async () => {
  const client = createQueryClient();
  const { fetched } = await mountAll(client, [STANDING_KEY, ENTITLEMENTS_KEY, SETTINGS_KEY]);
  clock += 1_000; // well inside their 30 s
  await act(async () => {
    await refreshStanding(client);
  });
  await settle();
  expect(fetched.sort()).toEqual(
    [JSON.stringify(STANDING_KEY), JSON.stringify(ENTITLEMENTS_KEY)].sort(),
  );
});

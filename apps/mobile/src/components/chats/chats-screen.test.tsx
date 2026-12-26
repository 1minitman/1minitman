import { CONVERSATION_SEARCH_MAX } from '@1minitman/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import ChatsScreen from '@/app/(tabs)/chats';
import { CONVERSATIONS_KEY, FRESH_MATCHES_KEY, rowTime } from '@/lib/chats';
import {
  chatsCalls,
  type ConversationRow,
  type ConversationsPage,
  type FreshMatch,
} from '@/lib/chats';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { profileCalls } from '@/lib/profile';
import { createEventBus } from '@/lib/realtime/event-bus';
import { requestsCalls } from '@/lib/requests';
import { inbox } from '@/lib/requests.test-support';
import { threadCalls } from '@/lib/thread';

// MOD-08-MOB-01 (P-0811): D8 and ES3 against a stand-in API and socket.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
const mockFocus: { effect: (() => void) | null } = { effect: null };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useFocusEffect: (effect: () => void) => {
    mockFocus.effect = effect;
  },
}));
jest.mock('@/lib/requests', () => ({
  ...jest.requireActual('@/lib/requests'),
  requestsCalls: { list: jest.fn() },
}));
jest.mock('@/lib/chats', () => {
  const actual: Record<string, unknown> & {
    rowTime: (iso: string, now: number, locale: string) => string;
  } = jest.requireActual('@/lib/chats');
  return {
    ...actual,
    chatsCalls: { conversations: jest.fn(), freshMatches: jest.fn() },
    // Counted: each chat row calls it once per render (P-1103).
    rowTime: jest.fn(actual.rowTime),
  };
});
jest.mock('@/lib/thread', () => ({
  ...jest.requireActual('@/lib/thread'),
  threadCalls: { search: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
const mockBus = createEventBus();
let mockPoll: number | false = false;
// The tab badges' /me read (P-0945): no waiting Direct Specs unless a test says so.
let mockRequestsWaiting = 0;
jest.mock('@/lib/badges', () => ({
  ...jest.requireActual('@/lib/badges'),
  useUnread: () => ({ chats: 0, likes: 0, activity: 0, requests: mockRequestsWaiting }),
}));
jest.mock('@/lib/realtime/realtime', () => ({
  realtime: () => ({ bus: mockBus }),
  useRealtimePoll: () => mockPoll,
}));

const calls = jest.mocked(chatsCalls);
const entitlements = jest.mocked(profileCalls.entitlements);
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const row = (n: number, over: Partial<ConversationRow> = {}): ConversationRow => ({
  conversation_id: `0190f0f0-0000-7000-8000-00000000c00${n}`,
  kind: 'match',
  state: 'open',
  match_id: null,
  other_user_id: `0190f0f0-0000-7000-8000-00000000u00${n}`,
  other_nickname: ['Amaka', 'Bisi', 'Chidi'][n - 1]!,
  other_photo_url: null,
  last_message_at: '2026-12-21T09:30:00.000Z',
  last_message_preview: `Hello ${n}`,
  unread_count: 0,
  holds_slot: true,
  muted: false,
  read_only_reason: null,
  ...over,
});
const pageOf = (items: ConversationRow[], extra: Partial<ConversationsPage> = {}) => ({
  items,
  next_cursor: null,
  has_more: false,
  ...extra,
});
const match = (n: number): FreshMatch =>
  ({
    id: `0190f0f0-0000-7000-8000-00000000m00${n}`,
    kind: 'mutual',
    status: 'active',
    intro_session_id: null,
    intro_expires_at: new Date(NOW + (5 * 60 + 20) * 60_000).toISOString(),
    created_at: '2026-12-21T08:00:00.000Z',
    intro_status: 'pending',
    decide_by: null,
    other: { user_id: 'u', nickname: 'Dayo', age: 29, photo_url: null },
  }) as unknown as FreshMatch;
const problem = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'backoff',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

let client: QueryClient;
const open = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <ChatsScreen />
    </QueryClientProvider>,
  );
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};

beforeEach(() => {
  jest
    .mocked(requestsCalls.list)
    .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
  jest.clearAllMocks();
  jest.useRealTimers();
  mockBus.clear();
  mockFocus.effect = null;
  mockPoll = false;
  for (const mock of [calls.conversations, calls.freshMatches, entitlements, mockRouter.push]) {
    mock.mockReset();
  }
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  useNetworkStore.setState({ online: true });
  calls.conversations.mockResolvedValue(pageOf([row(1), row(2, { unread_count: 3 })]));
  calls.freshMatches.mockResolvedValue({ items: [], next_cursor: null, has_more: false });
  entitlements.mockResolvedValue({
    role: 'member',
    plan: 'gold',
    is_verified: false,
    is_restricted: false,
    entitlements: { 'chat.full': true },
  } as never);
});

test('rows: name, last message, time, unread count, all read as one label', async () => {
  await open();
  expect(screen.getByTestId('screen.D8')).toBeOnTheScreen();
  expect(screen.getByText('Amaka')).toBeOnTheScreen();
  expect(screen.getByText('Hello 1')).toBeOnTheScreen();
  expect(screen.getByTestId(`chats.unread.${row(2).conversation_id}`)).toHaveTextContent('3');
  expect(
    screen.getByTestId(`chats.row.${row(2).conversation_id}`).props.accessibilityLabel,
  ).toMatch(/^Bisi, 3 unread, \d{2}:\d{2}$/);
  expect(screen.queryByTestId('chats.upsell')).toBeNull();
});

test('hidden member, muted, read-only and no messages yet', async () => {
  calls.conversations.mockResolvedValue(
    pageOf([
      row(1, { other_nickname: null }),
      row(2, { muted: true }),
      row(3, {
        read_only_reason: 'plan_lapsed',
        last_message_at: null,
        last_message_preview: null,
      }),
    ]),
  );
  await open();
  expect(screen.getByText('Member unavailable')).toBeOnTheScreen();
  expect(screen.getByTestId(`chats.muted.${row(2).conversation_id}`)).toBeOnTheScreen();
  expect(screen.getByText('Read only: your plan has ended')).toBeOnTheScreen();
});

test('fresh matches: hours left, opens the match; the row is hidden for a plan without intros', async () => {
  calls.freshMatches.mockResolvedValue({ items: [match(1)], next_cursor: null, has_more: false });
  await open();
  expect(screen.getByText('5 h left')).toBeOnTheScreen();
  await act(async () => fireEvent.press(screen.getByTestId(`chats.fresh.${match(1).id}`)));
  expect(mockRouter.push).toHaveBeenCalledWith(`/match/${match(1).id}`);
  await screen.unmount();
  calls.freshMatches.mockResolvedValue(null);
  await open();
  expect(screen.queryByTestId('chats.fresh')).toBeNull();
});

test('ES3: nothing yet; or matches but no chats, under the fresh row', async () => {
  calls.conversations.mockResolvedValue(pageOf([]));
  await open();
  expect(screen.getByTestId('chats.empty')).toHaveTextContent(/No matches yet/);
  await screen.unmount();
  calls.freshMatches.mockResolvedValue({ items: [match(1)], next_cursor: null, has_more: false });
  await open();
  expect(screen.getByTestId('chats.empty.matches')).toHaveTextContent(/No chats yet/);
  expect(screen.getByTestId('chats.fresh')).toBeOnTheScreen();
});

test('error: says why and retries', async () => {
  calls.conversations.mockRejectedValueOnce(problem('internal', 500));
  await open();
  expect(screen.getByTestId('chats.error')).toBeOnTheScreen();
  await act(async () => fireEvent.press(screen.getByTestId('chats.retry')));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(screen.getByText('Amaka')).toBeOnTheScreen();
});

const twoPages = () =>
  calls.conversations.mockImplementation(async (cursor) =>
    cursor ? pageOf([row(3)]) : pageOf([row(1)], { next_cursor: 'k1', has_more: true }),
  );

test('load more appends the next page', async () => {
  twoPages();
  await open();
  await act(async () => fireEvent.press(screen.getByTestId('chats.more')));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(calls.conversations).toHaveBeenLastCalledWith('k1');
  expect(screen.getByText('Chidi')).toBeOnTheScreen();
  expect(screen.queryByTestId('chats.more')).toBeNull();
});

test('load more is off while offline', async () => {
  twoPages();
  await open();
  expect(screen.getByTestId('chats.more')).toBeEnabled();
  await act(async () => useNetworkStore.setState({ online: false }));
  expect(screen.getByTestId('chats.more')).toBeDisabled();
});

test('a conversation event after load more starts again from a fresh first page', async () => {
  twoPages();
  await open();
  await act(async () => fireEvent.press(screen.getByTestId('chats.more')));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(screen.getByText('Chidi')).toBeOnTheScreen();
  await act(async () => mockBus.emit('message.new', { message: {} }));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(calls.conversations).toHaveBeenLastCalledWith();
  expect(screen.getByText('Amaka')).toBeOnTheScreen();
  expect(screen.queryByText('Chidi')).toBeNull();
  expect(screen.getByTestId('chats.more')).toBeOnTheScreen();
});

test('unread counts above 99 show as 99+', async () => {
  calls.conversations.mockResolvedValue(
    pageOf([row(1, { unread_count: 99 }), row(2, { unread_count: 100 })]),
  );
  await open();
  expect(screen.getByTestId(`chats.unread.${row(1).conversation_id}`)).toHaveTextContent('99', {
    exact: true,
  });
  expect(screen.getByTestId(`chats.unread.${row(2).conversation_id}`)).toHaveTextContent('99+', {
    exact: true,
  });
});

test('offline keeps the last list read, with its age', async () => {
  await open();
  await act(async () => useNetworkStore.setState({ online: false }));
  expect(screen.getByText('Amaka')).toBeOnTheScreen();
  expect(screen.getByTestId('chats.age')).toHaveTextContent(/^Offline · showing chats as of /);
});

test('a socket event reads the list again; an intro event reads the fresh row again', async () => {
  await open();
  expect(calls.conversations).toHaveBeenCalledTimes(1);
  await act(async () => mockBus.emit('message.new', { message: {} }));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(calls.conversations).toHaveBeenCalledTimes(2);
  expect(calls.freshMatches).toHaveBeenCalledTimes(1);
  await act(async () => mockBus.emit('match.created', {}));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(calls.freshMatches).toHaveBeenCalledTimes(2);
  expect(calls.conversations).toHaveBeenCalledTimes(2);
});

test('coming back to the tab reads the fresh row again; the first focus does not', async () => {
  await open();
  expect(calls.freshMatches).toHaveBeenCalledTimes(1);
  await act(async () => mockFocus.effect?.());
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(calls.freshMatches).toHaveBeenCalledTimes(1);
  await act(async () => mockFocus.effect?.());
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(calls.freshMatches).toHaveBeenCalledTimes(2);
});

test('"Message requests" shows when either list has one, opens H7, and follows request events', async () => {
  await open();
  expect(screen.queryByTestId('chats.requests')).toBeNull();
  jest
    .mocked(requestsCalls.list)
    .mockImplementation(async (list) =>
      list === 'filtered'
        ? { items: [inbox(1)], next_cursor: null, has_more: false }
        : { items: [], next_cursor: null, has_more: false },
    );
  await act(async () => mockBus.emit('request.new', {}));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  await fireEvent.press(screen.getByTestId('chats.requests'));
  expect(mockRouter.push).toHaveBeenCalledWith('/messages/requests');
});

test('"Message requests" says how many Direct Specs wait, as the tab badge counts them (P-0945)', async () => {
  jest
    .mocked(requestsCalls.list)
    .mockResolvedValue({ items: [inbox(1)], next_cursor: null, has_more: false });
  mockRequestsWaiting = 120;
  await open();
  expect(screen.getByTestId('chats.requests.count')).toHaveTextContent('99+');
  mockRequestsWaiting = 0;
});

test('a row still a request opens H8, not the thread (P-0815)', async () => {
  calls.conversations.mockResolvedValue(pageOf([row(1, { state: 'request' }), row(2)]));
  await open();
  await fireEvent.press(screen.getByTestId(`chats.row.${row(1).conversation_id}`));
  expect(mockRouter.push).toHaveBeenLastCalledWith(`/messages/${row(1).conversation_id}`);
  await fireEvent.press(screen.getByTestId(`chats.row.${row(2).conversation_id}`));
  expect(mockRouter.push).toHaveBeenLastCalledWith(`/chat/${row(2).conversation_id}`);
});

test('a row opens its thread (D9)', async () => {
  await open();
  await fireEvent.press(screen.getByTestId(`chats.row.${row(2).conversation_id}`));
  expect(mockRouter.push).toHaveBeenCalledWith(`/chat/${row(2).conversation_id}`);
  expect(screen.getByTestId(`chats.row.${row(2).conversation_id}`).props.accessibilityRole).toBe(
    'button',
  );
});

test('search: from two characters, after a pause; hits open their thread; none says so', async () => {
  const search = jest.mocked(threadCalls.search);
  const hit = {
    conversation_id: row(1).conversation_id,
    other_user_id: row(1).other_user_id,
    other_nickname: 'Amaka',
    other_photo_url: null,
    matched: 'message' as const,
    message_id: '0190f0f0-0000-7000-8000-0000000f0001',
    message_preview: 'see you at the park',
    message_created_at: '2026-12-21T09:30:00.000Z',
  };
  search.mockResolvedValue({ items: [hit], next_cursor: null, has_more: false });
  await open();
  // P-1013 (TRX-789): the field takes no more than the contract's `q` (CONVERSATION_SEARCH_MAX).
  expect(screen.getByTestId('chats-search').props.maxLength).toBe(CONVERSATION_SEARCH_MAX);
  await fireEvent.changeText(screen.getByTestId('chats-search'), 'p');
  await act(() => new Promise((r) => setTimeout(r, 350)));
  expect(search).not.toHaveBeenCalled();
  expect(screen.getByTestId('chats.list')).toBeOnTheScreen();
  await fireEvent.changeText(screen.getByTestId('chats-search'), ' park ');
  await act(() => new Promise((r) => setTimeout(r, 350)));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(search).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledWith('park');
  expect(screen.queryByTestId('chats.list')).toBeNull();
  const found = screen.getByTestId(`chats.hit.${hit.conversation_id}.${hit.message_id}`);
  expect(found.props.accessibilityLabel).toMatch(/^Amaka, see you at the park, /);
  await fireEvent.press(found);
  expect(mockRouter.push).toHaveBeenCalledWith(`/chat/${hit.conversation_id}`);
  search.mockResolvedValue({ items: [], next_cursor: null, has_more: false });
  await fireEvent.changeText(screen.getByTestId('chats-search'), 'zz');
  await act(() => new Promise((r) => setTimeout(r, 350)));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(screen.getByTestId('chats.search.none')).toHaveTextContent('No chats match “zz”.');
  await fireEvent.changeText(screen.getByTestId('chats-search'), '');
  await act(() => new Promise((r) => setTimeout(r, 350)));
  expect(screen.getByTestId('chats.list')).toBeOnTheScreen();
});

test('the Black Badge line shows without chat.full', async () => {
  entitlements.mockResolvedValue({
    role: 'member',
    plan: 'basic',
    is_verified: false,
    is_restricted: false,
    entitlements: { 'chat.full': false },
  } as never);
  await open();
  expect(screen.getByTestId('chats.upsell')).toHaveTextContent(/Black Badge/);
});

test('both lists poll while the socket is down (P-0810), and not while it is open', async () => {
  const interval = (key: readonly string[]) =>
    client.getQueryCache().find({ queryKey: key })?.observers[0]?.options.refetchInterval;
  mockPoll = 15_000;
  await open();
  expect(interval(CONVERSATIONS_KEY)).toBe(15_000);
  expect(interval(FRESH_MATCHES_KEY)).toBe(15_000);
  await screen.unmount();
  mockPoll = false;
  await open();
  expect(interval(CONVERSATIONS_KEY)).toBe(false);
});

test("a chat row loads the 256 px avatar, keyed by the photo's media id (P-1104)", async () => {
  const media = '0190f0f0-0000-7000-8000-0000000000aa';
  calls.conversations.mockResolvedValue(
    pageOf([
      row(1, {
        other_photo_url: 'https://m.test/o.webp',
        other_photo_media_id: media,
        other_photo_variants: { avatar: 'https://m.test/a.webp', card: null, full: null },
      }),
    ]),
  );
  await open();
  const photo = await screen.findByTestId(`chats.row.${row(1).conversation_id}.photo`);
  expect(photo.props.source).toEqual([
    { uri: 'https://m.test/a.webp', cacheKey: `${media}:avatar` },
  ]);
});

test('a new match redraws the fresh-matches strip, not the chat rows (P-1103)', async () => {
  const rows = Array.from({ length: 30 }, (_, i) =>
    row(i + 1, {
      conversation_id: `0190f0f0-0000-7000-8000-0000000c${String(i).padStart(4, '0')}`,
      other_nickname: `Person ${i + 1}`,
    }),
  );
  calls.conversations.mockResolvedValue(pageOf(rows));
  await open();
  await screen.findByText('Person 30');
  const timed = jest.mocked(rowTime);
  const before = timed.mock.calls.length;
  calls.freshMatches.mockResolvedValue({ items: [match(1)], next_cursor: null, has_more: false });
  await act(async () => mockBus.emit('match.created', {}));
  await waitFor(() => expect(calls.freshMatches).toHaveBeenCalledTimes(2));
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
  const redrawn = timed.mock.calls.length - before;
  console.log(`P1103-MEASURE chat rows redrawn on a new match: ${redrawn} of 30`);
  expect(redrawn).toBe(0);
});

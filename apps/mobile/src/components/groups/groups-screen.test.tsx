import { GROUP_NAME_MAX } from '@1minitman/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import GroupsScreen from '@/app/(tabs)/groups';
import { AppError } from '@/lib/errors';
import { GROUP_SEARCH_PAUSE_MS, groupsCalls } from '@/lib/groups';
import { group, pageOf } from '@/lib/groups.test-support';
import { useNetworkStore } from '@/lib/network';
import { createEventBus } from '@/lib/realtime/event-bus';

// MOD-12-MOB-01 (P-0867): D12 and ES4 against a stand-in API and socket.
const mockFocus: { effect: (() => void) | null } = { effect: null };
const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
  useFocusEffect: (effect: () => void) => {
    mockFocus.effect = effect;
  },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
const mockSelect = jest.fn();
jest.mock('@/lib/haptics', () => ({ useHaptic: jest.fn(() => mockSelect) }));
jest.mock('@/lib/groups', () => ({
  ...jest.requireActual('@/lib/groups'),
  groupsCalls: { list: jest.fn() },
}));
const mockBus = createEventBus();
let mockPoll: number | false = false;
jest.mock('@/lib/realtime/realtime', () => ({
  realtime: () => ({ bus: mockBus }),
  useRealtimePoll: () => mockPoll,
}));

const list = jest.mocked(groupsCalls.list);
const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <GroupsScreen />
    </QueryClientProvider>,
  );
  await flush();
};
const search = async (text: string) => {
  await fireEvent.changeText(screen.getByTestId('es4-q'), text);
  await act(() => new Promise((r) => setTimeout(r, 350)));
  await flush();
};

beforeEach(() => {
  jest.clearAllMocks();
  mockBus.clear();
  mockPoll = false;
  mockFocus.effect = null;
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  useNetworkStore.setState({ online: true });
  list.mockImplementation(async (query) =>
    query.mine
      ? pageOf([
          group(1, {
            my: {
              status: 'active',
              role: 'member',
              muted: false,
              unread_count: 120,
              last_read_at: null,
              joined_at: null,
              requested_at: null,
            },
          }),
          group(3, {
            my: {
              status: 'pending_approval',
              role: 'member',
              muted: false,
              unread_count: 0,
              last_read_at: null,
              joined_at: null,
              requested_at: null,
            },
          }),
        ])
      : pageOf([group(2, { topic: 'fitness', member_count: 48 })]),
  );
});

describe('D12 Groups', () => {
  it('my groups with unread and a waiting request; nearby groups to discover; no distance', async () => {
    await open();
    expect(screen.getByTestId('screen.D12')).toBeOnTheScreen();
    expect(list).toHaveBeenCalledWith({ mine: true }, null);
    expect(list).toHaveBeenCalledWith({ near: true, topic: null }, null);
    expect(screen.getByTestId(`groups.unread.${group(1).id}`)).toHaveTextContent('99+');
    expect(screen.getByTestId(`groups.row.${group(1).id}`).props.accessibilityLabel).toBe(
      'Lagos Readers, 12 members, 120 unread',
    );
    expect(screen.getByTestId(`groups.pending.${group(3).id}`)).toHaveTextContent('Request sent');
    const found = screen.getByTestId(`groups.row.${group(2).id}`);
    expect(found).toHaveTextContent(/Fitness · 48 members/);
    expect(found).not.toHaveTextContent(/km/);
    // A row is a button that opens the group's room (D13, P-0868).
    expect(found.props.accessibilityRole).toBe('button');
    await fireEvent.press(found);
    expect(mockPush).toHaveBeenCalledWith(`/group/${group(2).id}`);
  });

  it('a topic narrows the list (with the selection haptic); again clears it', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('groups.topic.music'));
    await flush();
    expect(mockSelect).toHaveBeenCalled();
    expect(list).toHaveBeenLastCalledWith({ near: true, topic: 'music' }, null);
    expect(screen.getByTestId('groups.topic.music').props.accessibilityState.checked).toBe(true);
    await fireEvent.press(screen.getByTestId('groups.topic.music'));
    await flush();
    expect(screen.getByTestId('groups.topic.music').props.accessibilityState.checked).toBe(false);
  });

  it('search replaces nearby after a pause; my groups step aside; ES4 when nothing matches', async () => {
    await open();
    list.mockResolvedValue(pageOf([]));
    await search('  zzz ');
    expect(list).toHaveBeenLastCalledWith({ q: 'zzz', topic: null }, null);
    expect(screen.queryByTestId('groups.mine')).toBeNull();
    expect(screen.getByTestId('groups.es4.search')).toHaveTextContent(/^No groups match “zzz”/);
  });

  it('search waits for the pause before it asks, then asks once; the field takes a group name at most', async () => {
    await open();
    expect(screen.getByTestId('es4-q').props.maxLength).toBe(GROUP_NAME_MAX);
    const searches = () => list.mock.calls.filter(([q]) => 'q' in q);
    await fireEvent.changeText(screen.getByTestId('es4-q'), 'lag');
    await act(() => new Promise((r) => setTimeout(r, GROUP_SEARCH_PAUSE_MS / 3)));
    await flush();
    expect(searches()).toHaveLength(0);
    await act(() => new Promise((r) => setTimeout(r, GROUP_SEARCH_PAUSE_MS)));
    await flush();
    expect(searches()).toEqual([[{ q: 'lag', topic: null }, null]]);
  });

  it('a group of mine found nearby shows no unread there', async () => {
    const own = group(4, {
      my: {
        status: 'active',
        role: 'member',
        muted: false,
        unread_count: 5,
        last_read_at: null,
        joined_at: null,
        requested_at: null,
      },
    });
    list.mockImplementation(async (query) => (query.mine ? pageOf([]) : pageOf([own])));
    await open();
    const row = screen.getByTestId(`groups.row.${own.id}`);
    expect(screen.queryByTestId(`groups.unread.${own.id}`)).toBeNull();
    expect(row.props.accessibilityLabel).not.toMatch(/unread/);
  });

  it('ES4: none nearby', async () => {
    list.mockResolvedValue(pageOf([]));
    await open();
    expect(screen.getByTestId('groups.es4.none')).toHaveTextContent(/^No groups nearby yet/);
    expect(screen.queryByText(/Create/)).toBeNull();
  });

  it('an error says why and retries; more pages load on request, not offline', async () => {
    list.mockImplementation(async (query, cursor) => {
      if (query.mine) return pageOf([]);
      if (cursor) return pageOf([group(3)]);
      throw new AppError({
        reason: 'internal',
        status: 500,
        requestId: 'req-1',
        retry: 'backoff',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      });
    });
    await open();
    expect(screen.getByTestId('groups.error')).toBeOnTheScreen();
    list.mockImplementation(async (query, cursor) =>
      query.mine
        ? pageOf([])
        : cursor
          ? pageOf([group(3)])
          : pageOf([group(2)], { next_cursor: 'c2', has_more: true }),
    );
    await fireEvent.press(screen.getByTestId('groups.retry'));
    await flush();
    await fireEvent.press(screen.getByTestId('groups.more'));
    await flush();
    expect(list).toHaveBeenLastCalledWith({ near: true, topic: null }, 'c2');
    expect(screen.getByTestId(`groups.row.${group(3).id}`)).toBeOnTheScreen();
  });

  // P-1013 (TRX-789) M6: groups off (404 feature_disabled) has no Retry that cannot succeed.
  it('groups turned off says so, with no retry', async () => {
    list.mockImplementation(async (query) => {
      if (query.mine) return pageOf([]);
      throw new AppError({
        reason: 'feature_disabled',
        status: 404,
        requestId: 'req-1',
        retry: 'never',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      });
    });
    await open();
    expect(screen.getByTestId('groups.error')).toHaveTextContent("This isn't available right now.");
    expect(screen.queryByTestId('groups.retry')).toBeNull();
  });

  it('offline keeps the last list with its age, and more is off', async () => {
    list.mockImplementation(async (query) =>
      query.mine ? pageOf([]) : pageOf([group(2)], { next_cursor: 'c2', has_more: true }),
    );
    await open();
    expect(screen.queryByTestId('groups.age')).toBeNull();
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('groups.age')).toHaveTextContent(
      /^Offline · showing chats as of |^Offline/,
    );
    expect(screen.getByTestId(`groups.row.${group(2).id}`)).toBeOnTheScreen();
    expect(screen.getByTestId('groups.more')).toBeDisabled();
  });

  it('a group change reads both lists again; a new message only mine; focus reads mine again', async () => {
    await open();
    const calls = () => ({
      mine: list.mock.calls.filter(([q]) => q.mine).length,
      found: list.mock.calls.filter(([q]) => !q.mine).length,
    });
    const before = calls();
    await act(async () => mockBus.emit('group.message.new', {}));
    await flush();
    expect(calls()).toEqual({ mine: before.mine + 1, found: before.found });
    await act(async () => mockBus.emit('group.updated', {}));
    await flush();
    expect(calls()).toEqual({ mine: before.mine + 2, found: before.found + 1 });
    await act(async () => mockFocus.effect?.());
    await act(async () => mockFocus.effect?.());
    await flush();
    expect(calls().mine).toBe(before.mine + 3);
  });
});

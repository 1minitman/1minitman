import { CONVERSATION_SEARCH_MAX } from '@1minitman/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import DetailsScreen from '@/app/chat/[id]/details';
import { chatsCalls, type ConversationRow } from '@/lib/chats';
import { discoveryCalls } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { createEventBus } from '@/lib/realtime/event-bus';
import { settingsCalls } from '@/lib/settings';
import { threadCalls } from '@/lib/thread';
import { CID, ME, NOW, OTHER, msg, pageOf } from '@/lib/thread.test-support';

// MOD-08-MOB-05 (P-0814): D10 against a stand-in API, socket and router.
const MATCH = '0190f0f0-0000-7000-8000-0000000000a9';
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ id: '0190f0f0-0000-7000-8000-00000000c001' }),
  useFocusEffect: jest.fn(),
  Stack: { Screen: () => null },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
const mockHaptic = jest.fn();
jest.mock('@/lib/haptics', () => ({ useHaptic: jest.fn(() => mockHaptic) }));
jest.mock('@/lib/thread', () => ({
  ...jest.requireActual('@/lib/thread'),
  threadCalls: {
    page: jest.fn(),
    search: jest.fn(),
    change: jest.fn(),
    media: jest.fn(),
    unmatch: jest.fn(),
  },
}));
jest.mock('@/lib/chats', () => ({
  ...jest.requireActual('@/lib/chats'),
  chatsCalls: { conversations: jest.fn(), freshMatches: jest.fn() },
}));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: { spec: jest.fn() },
}));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn() },
}));
const mockBus = createEventBus();
jest.mock('@/lib/realtime/realtime', () => ({
  realtime: () => ({ bus: mockBus, send: jest.fn() }),
  useRealtimePoll: () => false,
}));

const calls = jest.mocked(threadCalls);
const ROW: ConversationRow = {
  conversation_id: CID,
  kind: 'match',
  state: 'open',
  match_id: null,
  other_user_id: OTHER,
  other_nickname: 'Amaka',
  other_photo_url: null,
  last_message_at: null,
  last_message_preview: null,
  unread_count: 0,
  holds_slot: true,
  muted: false,
  read_only_reason: null,
};
const participant = pageOf([]).participant;
const problem = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const open = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <DetailsScreen />
    </QueryClientProvider>,
  );
  await flush();
};
const withMatch = () =>
  calls.page.mockResolvedValue({ ...pageOf([msg(1, OTHER)]), match_id: MATCH });

beforeEach(() => {
  jest.clearAllMocks();
  mockBus.clear();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  useNetworkStore.setState({ online: true });
  calls.page.mockResolvedValue(pageOf([msg(1, OTHER)]));
  calls.media.mockResolvedValue({ items: [], next_cursor: null, has_more: false });
  jest.mocked(chatsCalls.conversations).mockResolvedValue({
    items: [ROW],
    next_cursor: null,
    has_more: false,
  });
  jest.mocked(settingsCalls.me).mockResolvedValue({ id: ME } as never);
  jest
    .mocked(discoveryCalls.spec)
    .mockResolvedValue({ user_id: OTHER, nickname: 'Amaka', age: 27, is_verified: true } as never);
});

describe('D10 details', () => {
  it('the member from their Spec: name, age and the verified mark', async () => {
    await open();
    expect(screen.getByTestId('screen.D10')).toBeOnTheScreen();
    expect(discoveryCalls.spec).toHaveBeenCalledWith(OTHER);
    expect(screen.getByTestId('details.member')).toHaveTextContent(/Amaka, 27/);
    expect(screen.getByTestId('details.verified')).toBeOnTheScreen();
  });

  it('the thread names the member (P-0837): their Spec, Report and Block, with no list row', async () => {
    jest
      .mocked(chatsCalls.conversations)
      .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    const TUNDE = '0190f0f0-0000-7000-8000-0000000000e9';
    calls.page.mockResolvedValue(
      pageOf([msg(1, OTHER)], {
        other: { user_id: TUNDE, nickname: 'Tunde', photo_url: null, is_verified: false },
      }),
    );
    jest.mocked(discoveryCalls.spec).mockResolvedValue({
      user_id: TUNDE,
      nickname: 'Tunde',
      age: 31,
      is_verified: false,
    } as never);
    await open();
    expect(discoveryCalls.spec).toHaveBeenCalledWith(TUNDE);
    expect(screen.getByTestId('details.member')).toHaveTextContent(/Tunde, 31/);
    expect(screen.queryByTestId('details.verified')).toBeNull();
    await fireEvent.press(screen.getByTestId('details.block'));
    expect(mockRouter.push).toHaveBeenLastCalledWith({
      pathname: '/block/[userId]',
      params: { userId: TUNDE, surface: 'chat_actions', name: 'Tunde' },
    });
  });

  it('without the list row (GAP-MOD08-63): a placeholder, no Spec read, no Report or Block', async () => {
    jest
      .mocked(chatsCalls.conversations)
      .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    await open();
    expect(screen.getByTestId('details.member')).toHaveTextContent('Member unavailable');
    expect(discoveryCalls.spec).not.toHaveBeenCalled();
    expect(screen.queryByTestId('details.report')).toBeNull();
    expect(screen.queryByTestId('details.block')).toBeNull();
  });

  it('mute shows at once and is saved; a refusal puts it back and says why', async () => {
    calls.change.mockResolvedValueOnce({ ...participant, muted: true });
    await open();
    expect(screen.getByTestId('details.mute').props.value).toBe(false);
    await fireEvent(screen.getByTestId('details.mute'), 'valueChange', true);
    await flush();
    expect(calls.change).toHaveBeenCalledWith(CID, { muted: true });
    expect(screen.getByTestId('details.mute').props.value).toBe(true);
    calls.change.mockRejectedValueOnce(problem('internal', 500));
    await fireEvent(screen.getByTestId('details.mute'), 'valueChange', false);
    await flush();
    expect(screen.getByTestId('details.mute').props.value).toBe(true);
    expect(screen.getByTestId('details.changeFailed')).toBeOnTheScreen();
  });

  it('a saved change reads the Chats list again (muted shows there)', async () => {
    calls.change.mockResolvedValueOnce({ ...participant, muted: true });
    await open();
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    await fireEvent(screen.getByTestId('details.mute'), 'valueChange', true);
    await flush();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['chats', 'conversations'] });
    invalidate.mockClear();
    calls.change.mockRejectedValueOnce(problem('internal', 500));
    await fireEvent(screen.getByTestId('details.mute'), 'valueChange', false);
    await flush();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('read receipts: "Use my default" follows the member’s setting (null); on and off are explicit', async () => {
    calls.change.mockImplementation(async (_id, change) => ({ ...participant, ...change }));
    await open();
    expect(screen.getByTestId('details.receipts.default').props.accessibilityState.checked).toBe(
      true,
    );
    expect(screen.getByTestId('details.receipts.default')).toHaveTextContent(/Use my default/);
    await fireEvent.press(screen.getByTestId('details.receipts.off'));
    await flush();
    expect(calls.change).toHaveBeenLastCalledWith(CID, { send_read_receipts: false });
    expect(screen.getByTestId('details.receipts.off').props.accessibilityState.checked).toBe(true);
    await fireEvent.press(screen.getByTestId('details.receipts.default'));
    await flush();
    expect(calls.change).toHaveBeenLastCalledWith(CID, { send_read_receipts: null });
  });

  it('archive saves and goes back to Chats; a refusal stays', async () => {
    calls.change.mockResolvedValueOnce({ ...participant, archived: true });
    await open();
    await fireEvent.press(screen.getByTestId('details.archive'));
    await flush();
    expect(calls.change).toHaveBeenCalledWith(CID, { archived: true });
    expect(mockRouter.replace).toHaveBeenCalledWith('/(tabs)/chats');
    mockRouter.replace.mockClear();
    calls.change.mockRejectedValueOnce(problem('internal', 500));
    await fireEvent.press(screen.getByTestId('details.archive'));
    await flush();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('search in this chat passes the conversation; a hit goes back to the thread', async () => {
    calls.search.mockResolvedValue({
      items: [
        {
          conversation_id: CID,
          other_user_id: OTHER,
          other_nickname: 'Amaka',
          other_photo_url: null,
          matched: 'message',
          message_id: msg(1, OTHER).id,
          message_preview: 'the park at six',
          message_created_at: msg(1, OTHER).created_at,
        },
      ],
      next_cursor: null,
      has_more: false,
    });
    await open();
    // P-1013 (TRX-789): the field takes no more than the contract's `q` (CONVERSATION_SEARCH_MAX).
    expect(screen.getByTestId('d10-search').props.maxLength).toBe(CONVERSATION_SEARCH_MAX);
    await fireEvent.changeText(screen.getByTestId('d10-search'), 'park');
    await act(() => new Promise((r) => setTimeout(r, 350)));
    await flush();
    expect(calls.search).toHaveBeenCalledWith('park', null, CID);
    await fireEvent.press(screen.getByTestId(`details.hit.${msg(1, OTHER).id}`));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('shared media: the photos with an address; none yet says so', async () => {
    await open();
    expect(screen.getByTestId('details.media.none')).toHaveTextContent('No shared media yet.');
    await screen.unmount();
    const item = (n: number, url: string | null) => ({
      id: `0190f0f0-0000-7000-8000-00000000a${n}00`,
      media_id: `0190f0f0-0000-7000-8000-00000000b${n}00`,
      position: 0,
      url,
      url_expires_at: url ? '2030-01-01T00:00:00.000Z' : null,
      duration_ms: null,
      message_id: msg(n, OTHER).id,
      kind: 'image' as const,
      created_at: msg(n, OTHER).created_at,
    });
    calls.media.mockResolvedValue({
      items: [item(1, 'https://media.example.test/a.webp'), item(2, null)],
      next_cursor: null,
      has_more: false,
    });
    await open();
    expect(screen.getByTestId(`details.media.${item(1, null).id}`).props.source).toEqual([
      { uri: 'https://media.example.test/a.webp' },
    ]);
    expect(screen.queryByTestId(`details.media.${item(2, null).id}`)).toBeNull();
  });

  it('Report and Block open H3 and H4 with the chat context', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('details.report'));
    expect(mockRouter.push).toHaveBeenLastCalledWith({
      pathname: '/report/[userId]',
      params: { userId: OTHER, context: 'chat_actions', name: 'Amaka' },
    });
    await fireEvent.press(screen.getByTestId('details.block'));
    expect(mockRouter.push).toHaveBeenLastCalledWith({
      pathname: '/block/[userId]',
      params: { userId: OTHER, surface: 'chat_actions', name: 'Amaka' },
    });
  });

  it('a closed chat has no settings to change', async () => {
    calls.page.mockResolvedValue(
      pageOf([msg(1, OTHER)], { participant: { ...participant, state: 'closed' } }),
    );
    await open();
    expect(screen.getByTestId('details.closed')).toBeOnTheScreen();
    expect(screen.queryByTestId('details.mute')).toBeNull();
  });
});

describe('D10 unmatch', () => {
  it('is hidden while the API does not send the match (GAP-MOD08-64)', async () => {
    await open();
    expect(screen.queryByTestId('details.unmatch')).toBeNull();
  });

  it('asks first, with the warning haptic; "Keep the match" changes nothing', async () => {
    withMatch();
    await open();
    await fireEvent.press(screen.getByTestId('details.unmatch'));
    expect(mockHaptic).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('details.unmatch.confirm')).toHaveTextContent(/Unmatch Amaka\?/);
    await fireEvent.press(screen.getByTestId('details.unmatch.keep'));
    expect(calls.unmatch).not.toHaveBeenCalled();
    expect(screen.queryByTestId('details.unmatch.confirm')).toBeNull();
  });

  it('confirmed: unmatches by the match id, reads both lists again and goes to Chats', async () => {
    withMatch();
    calls.unmatch.mockResolvedValue();
    await open();
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    await fireEvent.press(screen.getByTestId('details.unmatch'));
    await fireEvent.press(screen.getByTestId('details.unmatch.yes'));
    await flush();
    expect(calls.unmatch).toHaveBeenCalledWith(MATCH);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(
      expect.arrayContaining([
        ['chats', 'conversations'],
        ['chats', 'fresh-matches'],
      ]),
    );
    expect(mockRouter.replace).toHaveBeenCalledWith('/(tabs)/chats');
  });

  it('offline it cannot be confirmed and nothing is queued; a refusal says why and stays', async () => {
    withMatch();
    calls.unmatch.mockRejectedValue(problem('internal', 500));
    await open();
    await fireEvent.press(screen.getByTestId('details.unmatch'));
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('details.unmatch.offline')).toBeOnTheScreen();
    expect(screen.getByTestId('details.unmatch.yes')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('details.unmatch.yes'));
    await flush();
    expect(calls.unmatch).not.toHaveBeenCalled();
    await act(async () => useNetworkStore.setState({ online: true }));
    await fireEvent.press(screen.getByTestId('details.unmatch.yes'));
    await flush();
    expect(calls.unmatch).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('details.unmatch.failed')).toBeOnTheScreen();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('the chat closing while open hides Unmatch and the settings', async () => {
    withMatch();
    await open();
    expect(screen.getByTestId('details.unmatch')).toBeOnTheScreen();
    await act(() =>
      mockBus.emit('conversation.closed', { conversation_id: CID, reason: 'unmatched' }),
    );
    await flush();
    expect(screen.queryByTestId('details.unmatch')).toBeNull();
    expect(screen.getByTestId('details.closed')).toBeOnTheScreen();
  });
});

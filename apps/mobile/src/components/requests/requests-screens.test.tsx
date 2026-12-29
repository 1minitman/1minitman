import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Alert } from 'react-native';
import DirectSpecScreen from '@/app/direct-spec/[userId]';
import RequestScreen from '@/app/messages/[id]';
import RequestsScreen from '@/app/messages/requests';
import { rulePackCalls, type AbuseRulePack } from '@/lib/abuse-rule-pack';
import { chatsCalls } from '@/lib/chats';
import { discoveryCalls } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { profileCalls } from '@/lib/profile';
import { createEventBus } from '@/lib/realtime/event-bus';
import { requestsCalls } from '@/lib/requests';
import { NOW, SENDER, inbox, pageOf } from '@/lib/requests.test-support';

// MOD-08-MOB-06 (P-0815): D11, H7 and H8 against a stand-in API, socket and router.
const TARGET = '0190f0f0-0000-7000-8000-0000000000e2';
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
const mockParams: { value: Record<string, string> } = { value: {} };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams.value,
  useFocusEffect: jest.fn(),
  Stack: { Screen: () => null },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
let mockIds = 0;
jest.mock('@/lib/id', () => ({ uuidv7: () => `key-${(mockIds += 1)}` }));
jest.mock('@/lib/requests', () => ({
  ...jest.requireActual('@/lib/requests'),
  requestsCalls: { send: jest.fn(), list: jest.fn(), accept: jest.fn(), decline: jest.fn() },
}));
jest.mock('@/lib/chats', () => ({
  ...jest.requireActual('@/lib/chats'),
  chatsCalls: { conversations: jest.fn(), freshMatches: jest.fn() },
}));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: { spec: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
const mockBus = createEventBus();
jest.mock('@/lib/realtime/realtime', () => ({
  realtime: () => ({ bus: mockBus }),
  useRealtimePoll: () => false,
}));

const calls = jest.mocked(requestsCalls);
const problem = (reason: string, status: number, extra: { limit?: number; used?: number } = {}) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
    ...extra,
  });
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const open = async (ui: ReactElement) => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  await flush();
};
const gold = (perWeek: number) =>
  ({
    role: 'member',
    plan: 'gold',
    is_verified: true,
    is_restricted: false,
    entitlements: { 'direct_specs.per_week': perWeek },
  }) as never;
const row = (over: Record<string, unknown> = {}) => ({
  conversation_id: inbox(1).conversation_id,
  kind: 'direct_spec',
  state: 'request',
  other_user_id: TARGET,
  other_nickname: 'Tunde',
  other_photo_url: null,
  last_message_at: null,
  last_message_preview: null,
  unread_count: 0,
  holds_slot: false,
  muted: false,
  read_only_reason: null,
  ...over,
});

// D11 reads the client rule pack (P-1194); the hook calls this object, so the stand-in goes on it.
const pack = jest.spyOn(rulePackCalls, 'pack');
const NOTE_RULES: AbuseRulePack = {
  version: 'v1',
  rules: [
    {
      key: 'contact_details',
      kind: 'keyword',
      pattern: 'whatsapp',
      applies_to: ['dm_note'],
      locales: [],
    },
    { key: 'spam_words', kind: 'keyword', pattern: 'crypto', applies_to: ['dm_note'], locales: [] },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
  pack.mockResolvedValue({ version: 'v0', rules: [] });
  mockBus.clear();
  mockIds = 0;
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  useNetworkStore.setState({ online: true });
  mockParams.value = {};
  jest.mocked(profileCalls.entitlements).mockResolvedValue(gold(20));
  jest
    .mocked(discoveryCalls.spec)
    .mockResolvedValue({ user_id: TARGET, nickname: 'Tunde', age: 30, is_verified: true } as never);
  calls.list.mockImplementation(async (list) =>
    list === 'pending' ? pageOf([inbox(1)]) : pageOf([inbox(2)]),
  );
  jest
    .mocked(chatsCalls.conversations)
    .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
});

describe('D11 Direct Spec', () => {
  beforeEach(() => {
    mockParams.value = { userId: TARGET };
  });
  const write = async (text: string) => fireEvent.changeText(screen.getByTestId('d11-msg'), text);
  const send = async () => {
    await fireEvent.press(screen.getByTestId('d11.send'));
    await flush();
  };

  it('says the weekly allowance, counts the note and sends it trimmed with a key', async () => {
    calls.send.mockResolvedValue({} as never);
    await open(<DirectSpecScreen />);
    expect(screen.getByRole('header')).toHaveTextContent('Direct Spec to Tunde');
    expect(screen.getByTestId('d11.week')).toHaveTextContent(/up to 20 Direct Specs a week/);
    await write('  Hi Tunde ');
    expect(screen.getByText('8 of 200 characters')).toBeOnTheScreen();
    await send();
    expect(calls.send).toHaveBeenCalledWith({
      targetId: TARGET,
      note: 'Hi Tunde',
      idempotencyKey: 'key-1',
      promptAnswerId: null,
    });
    expect(screen.getByTestId('d11.sent')).toHaveTextContent(/Tunde will see your Direct Spec/);
  });

  it('a reply to a prompt answer quotes it and sends its id; one no longer shown is a plain note', async () => {
    const PA = '0190f0f0-0000-7000-8000-00000000a001';
    jest.mocked(discoveryCalls.spec).mockResolvedValue({
      user_id: TARGET,
      nickname: 'Tunde',
      age: 30,
      is_verified: true,
      prompts: [
        {
          id: PA,
          position: 1,
          prompt_id: 1,
          text_key: 'pm8.prompt',
          kind: 'text',
          text: 'Suya at midnight',
          voice_url: null,
          voice_url_expires_at: null,
          voice_duration_ms: null,
        },
      ],
    } as never);
    calls.send.mockResolvedValue({} as never);
    mockParams.value = { userId: TARGET, promptAnswerId: PA };
    await open(<DirectSpecScreen />);
    expect(screen.getByTestId('d11.replyTo')).toHaveTextContent(/Suya at midnight/);
    await write('Same!');
    await send();
    expect(calls.send).toHaveBeenCalledWith(expect.objectContaining({ promptAnswerId: PA }));
    await screen.unmount();
    calls.send.mockClear();
    mockParams.value = { userId: TARGET, promptAnswerId: '0190f0f0-0000-7000-8000-00000000a0ff' };
    await open(<DirectSpecScreen />);
    expect(screen.queryByTestId('d11.replyTo')).toBeNull();
    await write('Hi');
    await send();
    expect(calls.send).toHaveBeenCalledWith(expect.objectContaining({ promptAnswerId: null }));
  });

  it('a failed connection keeps the note and its key, so trying again is the same Direct Spec', async () => {
    calls.send.mockRejectedValueOnce(problem('network', 0)).mockResolvedValueOnce({} as never);
    await open(<DirectSpecScreen />);
    await write('Hi');
    await send();
    expect(screen.getByTestId('d11-msg').props.value).toBe('Hi');
    expect(screen.getByTestId('d11-msg.error')).toBeOnTheScreen();
    await send();
    expect(calls.send.mock.calls.map(([spec]) => spec.idempotencyKey)).toEqual(['key-1', 'key-1']);
    expect(screen.getByTestId('d11.sent')).toBeOnTheScreen();
  });

  it('a 422 on the note says what is wrong with it, not the generic wording (P-1012)', async () => {
    calls.send.mockRejectedValueOnce(
      new AppError({
        ...problem('validation', 422),
        fields: [{ path: 'note', code: 'contact_details', message: 'x' }] as AppError['fields'],
      }),
    );
    await open(<DirectSpecScreen />);
    await write('call me on 555');
    await send();
    expect(screen.getByTestId('d11-msg.error')).toHaveTextContent(/contact details/i);
  });

  // P-1194 (GAP-MOD09-12): what the API would refuse is said as it is typed, and not sent.
  it('a note the rule pack refuses says why and cannot be sent', async () => {
    pack.mockResolvedValue(NOTE_RULES);
    await open(<DirectSpecScreen />);
    await write('my WhatsApp is open');
    expect(screen.getByTestId('d11-msg.error')).toHaveTextContent(
      'Remove contact details from Your note.',
    );
    expect(screen.getByTestId('d11.send').props.accessibilityState?.disabled).toBe(true);
    await send();
    expect(calls.send).not.toHaveBeenCalled();

    await write('want some crypto?');
    expect(screen.getByTestId('d11-msg.error')).toHaveTextContent(
      "This wasn't sent because it may break our safety rules. Edit it and try again.",
    );
    await write('Hi Tunde');
    expect(screen.queryByTestId('d11-msg.error')).toBeNull();
    calls.send.mockResolvedValue({} as never);
    await send();
    expect(calls.send).toHaveBeenCalledTimes(1);
  });

  it('an edited note is a new Direct Spec with a new key', async () => {
    calls.send
      .mockRejectedValueOnce(problem('safety_filter', 422))
      .mockResolvedValueOnce({} as never);
    await open(<DirectSpecScreen />);
    await write('call me on 555');
    await send();
    expect(screen.getByTestId('d11-msg').props.value).toBe('call me on 555');
    await write('Hi there');
    await send();
    expect(calls.send.mock.calls.map(([spec]) => spec.idempotencyKey)).toEqual(['key-1', 'key-2']);
  });

  it('the week used up says how many of how many', async () => {
    calls.send.mockRejectedValue(problem('quota_exhausted', 402, { limit: 20, used: 20 }));
    await open(<DirectSpecScreen />);
    await write('Hi');
    await send();
    expect(screen.getByTestId('d11.quota')).toHaveTextContent(
      "You've used 20 of 20 Direct Specs this week.",
    );
    expect(screen.queryByTestId('d11-msg')).toBeNull();
  });

  it.each([
    ['conversation_exists', 409, 'd11.exists', /already have a chat or request with Tunde/],
    ['not_found', 404, 'd11.unavailable', /isn't available/],
    ['entitlement', 403, 'd11.notGold', /come with Gold/],
  ])('%s ends with its own line', async (reason, status, testID, text) => {
    calls.send.mockRejectedValue(problem(reason, status));
    await open(<DirectSpecScreen />);
    await write('Hi');
    await send();
    expect(screen.getByTestId(testID)).toHaveTextContent(text);
  });

  it('without Gold there is no composer and no upgrade button', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(gold(0));
    await open(<DirectSpecScreen />);
    expect(screen.getByTestId('d11.notGold')).toBeOnTheScreen();
    expect(screen.queryByTestId('d11-msg')).toBeNull();
  });

  it('offline and over the cap Send is off', async () => {
    await open(<DirectSpecScreen />);
    await write('x'.repeat(201));
    expect(screen.getByTestId('d11-msg.error')).toHaveTextContent(/at most 200 characters/);
    expect(screen.getByTestId('d11.send')).toBeDisabled();
    await write('Hi');
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('d11.offline')).toBeOnTheScreen();
    expect(screen.getByTestId('d11.send')).toBeDisabled();
  });
});

describe('H7 Message requests', () => {
  it('pending first; Filtered on its tab with its note; rows open H8', async () => {
    await open(<RequestsScreen />);
    expect(calls.list).toHaveBeenCalledWith('pending', null);
    expect(screen.getByTestId('requests.tab.pending').props.accessibilityState.selected).toBe(true);
    const label = screen.getByTestId(`requests.open.${inbox(1).id}`).props.accessibilityLabel;
    expect(label).toBe('Amaka, 27, Note 1, 3 days left to reply');
    await fireEvent.press(screen.getByTestId('requests.tab.filtered'));
    await flush();
    expect(calls.list).toHaveBeenCalledWith('filtered', null);
    expect(screen.getByTestId('requests.filteredNote')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId(`requests.open.${inbox(2).id}`));
    expect(mockRouter.push).toHaveBeenCalledWith(`/messages/${inbox(2).conversation_id}`);
  });

  it('empty says so per list', async () => {
    calls.list.mockResolvedValue(pageOf([]));
    await open(<RequestsScreen />);
    expect(screen.getByTestId('requests.empty.pending')).toBeOnTheScreen();
  });

  it('Accept is named for the sender and opens the chat; the lists are read again', async () => {
    calls.accept.mockResolvedValue({ conversation_id: inbox(1).conversation_id });
    await open(<RequestsScreen />);
    const accept = screen.getByTestId(`requests.accept.${inbox(1).id}`);
    expect(accept.props.accessibilityLabel).toBe('Accept Amaka');
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    await fireEvent.press(accept);
    await flush();
    expect(calls.accept).toHaveBeenCalledWith(inbox(1).id, expect.any(String));
    expect(mockRouter.push).toHaveBeenCalledWith(`/chat/${inbox(1).conversation_id}`);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(
      expect.arrayContaining([['requests'], ['chats', 'conversations']]),
    );
  });

  it('P-1168: Accept again after a lost answer keeps its key, so the first answer comes back', async () => {
    calls.accept
      .mockRejectedValueOnce(
        new AppError({
          reason: 'timeout',
          status: null,
          requestId: null,
          retry: 'backoff',
          fields: [],
          upsell: null,
          until: null,
          retryAfterSeconds: null,
        }),
      )
      .mockResolvedValueOnce({ conversation_id: inbox(1).conversation_id });
    await open(<RequestsScreen />);
    await fireEvent.press(screen.getByTestId(`requests.accept.${inbox(1).id}`));
    await flush();
    expect(mockRouter.push).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId(`requests.accept.${inbox(1).id}`));
    await flush();
    expect(calls.accept.mock.calls).toEqual([
      [inbox(1).id, 'key-1'],
      [inbox(1).id, 'key-1'],
    ]);
    expect(mockRouter.push).toHaveBeenCalledWith(`/chat/${inbox(1).conversation_id}`);
  });

  it('Accept past the fair-use mark shows the notice before the chat', async () => {
    calls.accept.mockResolvedValue({
      conversation_id: inbox(1).conversation_id,
      notice: { key: 'chat.fair_use' },
    });
    await open(<RequestsScreen />);
    await fireEvent.press(screen.getByTestId(`requests.accept.${inbox(1).id}`));
    await flush();
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(screen.getByTestId(`requests.fairUse.${inbox(1).id}`)).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId(`requests.toChat.${inbox(1).id}`));
    expect(mockRouter.push).toHaveBeenCalledWith(`/chat/${inbox(1).conversation_id}`);
  });

  it('accept at the conversation limit says why and stays; an answered one reads the list again', async () => {
    calls.accept.mockRejectedValueOnce(problem('conversation_limit', 403));
    await open(<RequestsScreen />);
    await fireEvent.press(screen.getByTestId(`requests.accept.${inbox(1).id}`));
    await flush();
    expect(screen.getByTestId(`requests.failed.${inbox(1).id}`)).toBeOnTheScreen();
    expect(mockRouter.push).not.toHaveBeenCalled();
    calls.accept.mockRejectedValueOnce(problem('not_pending', 409));
    const before = calls.list.mock.calls.length;
    await fireEvent.press(screen.getByTestId(`requests.accept.${inbox(1).id}`));
    await flush();
    expect(screen.getByTestId(`requests.failed.${inbox(1).id}`)).toHaveTextContent(
      'This request has already been answered.',
    );
    expect(calls.list.mock.calls.length).toBeGreaterThan(before);
  });

  // P-1013 (TRX-789) M15: a request that is gone (404) reads the lists again, as not_pending does.
  it('Accept on a request that is gone (404) says so and reads the lists again', async () => {
    await open(<RequestsScreen />);
    calls.accept.mockRejectedValueOnce(problem('not_found', 404));
    const before = calls.list.mock.calls.length;
    await fireEvent.press(screen.getByTestId(`requests.accept.${inbox(1).id}`));
    await flush();
    expect(screen.getByTestId(`requests.failed.${inbox(1).id}`)).toHaveTextContent(
      "We couldn't find that. It may have been removed.",
    );
    expect(calls.list.mock.calls.length).toBeGreaterThan(before);
  });

  it('Decline asks first, then declines', async () => {
    calls.decline.mockResolvedValue();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await open(<RequestsScreen />);
    await fireEvent.press(screen.getByTestId(`requests.decline.${inbox(1).id}`));
    expect(calls.decline).not.toHaveBeenCalled();
    expect(alert.mock.calls[0]![0]).toBe("Decline Amaka's request?");
    await act(async () =>
      alert.mock.calls[0]![2]!.find((button) => button.style === 'destructive')!.onPress!(),
    );
    await flush();
    expect(calls.decline).toHaveBeenCalledWith(inbox(1).id, expect.any(String));
  });

  it('offline Accept and Decline are off', async () => {
    await open(<RequestsScreen />);
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId(`requests.accept.${inbox(1).id}`)).toBeDisabled();
    expect(screen.getByTestId(`requests.decline.${inbox(1).id}`)).toBeDisabled();
  });

  it('a new request reads the lists again', async () => {
    await open(<RequestsScreen />);
    const before = calls.list.mock.calls.length;
    await act(() => mockBus.emit('request.new', {}));
    await flush();
    expect(calls.list.mock.calls.length).toBeGreaterThan(before);
  });
});

describe('H8 one request', () => {
  it('to me: the sender, the note, Accept, Decline, Block and Report', async () => {
    mockParams.value = { id: inbox(2).conversation_id };
    await open(<RequestScreen />);
    expect(screen.getByRole('header')).toHaveTextContent('Bisi');
    expect(screen.getByTestId(`requests.accept.${inbox(2).id}`)).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('h8.block'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/block/[userId]',
      params: { userId: SENDER, surface: 'dm_thread' },
    });
    // Report the sender from the request (P-0879): H3 from dm_thread, about the person.
    await fireEvent.press(screen.getByTestId('h8.report'));
    expect(mockRouter.push).toHaveBeenLastCalledWith({
      pathname: '/report/[userId]',
      params: { userId: SENDER, context: 'dm_thread' },
    });
  });

  it('mine: only that it waits for a reply', async () => {
    jest.mocked(chatsCalls.conversations).mockResolvedValue({
      items: [row({ conversation_id: '0190f0f0-0000-7000-8000-00000000c009' })],
      next_cursor: null,
      has_more: false,
    } as never);
    mockParams.value = { id: '0190f0f0-0000-7000-8000-00000000c009' };
    await open(<RequestScreen />);
    expect(screen.getByTestId('h8.waiting')).toHaveTextContent(
      'Your Direct Spec to Tunde is waiting for a reply.',
    );
    expect(screen.queryByTestId('h8.block')).toBeNull();
    expect(screen.queryByTestId('h8.report')).toBeNull();
  });

  it('accepted: hands over to the chat', async () => {
    jest.mocked(chatsCalls.conversations).mockResolvedValue({
      items: [row({ conversation_id: '0190f0f0-0000-7000-8000-00000000c009', state: 'open' })],
      next_cursor: null,
      has_more: false,
    } as never);
    mockParams.value = { id: '0190f0f0-0000-7000-8000-00000000c009' };
    await open(<RequestScreen />);
    expect(mockRouter.replace).toHaveBeenCalledWith('/chat/0190f0f0-0000-7000-8000-00000000c009');
  });

  it('neither: not available, with a way to Chats', async () => {
    mockParams.value = { id: '0190f0f0-0000-7000-8000-00000000c00f' };
    await open(<RequestScreen />);
    expect(screen.getByTestId('h8.unavailable')).toBeOnTheScreen();
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import { Alert, Dimensions, Keyboard, StyleSheet } from 'react-native';
import ChatScreen from '@/app/chat/[id]';
import { CONVERSATIONS_KEY, chatsCalls, type ConversationRow } from '@/lib/chats';
import { useConfigStore } from '@/lib/config';
import { AppError } from '@/lib/errors';
import { registerChatSender, useChatOutboxStore } from '@/lib/chat-outbox';
import { useNetworkStore } from '@/lib/network';
import { outbox } from '@/lib/outbox';
import { useFlagsStore } from '@/stores/flags';
import { profileCalls } from '@/lib/profile';
import { effectsCalls } from '@/lib/effects';
import { createEventBus } from '@/lib/realtime/event-bus';
import { settingsCalls } from '@/lib/settings';
import { threadCalls } from '@/lib/thread';
import { CID, ME, NOW, OTHER, msg, pageOf } from '@/lib/thread.test-support';

// MOD-08-MOB-03 (P-0813): D9 against a stand-in API, socket, router and clipboard.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ id: '0190f0f0-0000-7000-8000-00000000c001' }),
  useFocusEffect: jest.fn(),
  Stack: { Screen: () => null },
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(), getStringAsync: jest.fn() }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
let mockIds = 0;
jest.mock('@/lib/id', () => ({
  uuidv7: () => `0190f0f0-0000-7000-8000-${String((mockIds += 1)).padStart(12, '0')}`,
}));
jest.mock('@/lib/thread', () => ({
  ...jest.requireActual('@/lib/thread'),
  MEDIA_WAITS_MS: [1, 1],
  threadCalls: {
    page: jest.fn(),
    send: jest.fn(),
    remove: jest.fn(),
    react: jest.fn(),
    unreact: jest.fn(),
    read: jest.fn(),
    search: jest.fn(),
  },
}));
jest.mock('@/lib/chats', () => ({
  ...jest.requireActual('@/lib/chats'),
  chatsCalls: { conversations: jest.fn(), freshMatches: jest.fn() },
}));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn(), settings: jest.fn() },
}));
jest.mock('expo-audio', () => ({
  useAudioPlayer: () => ({ play: jest.fn(), pause: jest.fn(), seekTo: jest.fn(async () => {}) }),
  useAudioPlayerStatus: () => ({ playing: false }),
}));
jest.mock('@/components/chat/voice-note', () => {
  const { Pressable, Text } = jest.requireActual('react-native');
  return {
    ...jest.requireActual('@/components/chat/voice-note'),
    VoiceRecorder: ({
      testID,
      onUploaded,
      onCancel,
      kind,
      capMs,
    }: {
      testID: string;
      onUploaded: (mediaId: string, durationMs: number) => void;
      onCancel: () => void;
      kind: string;
      capMs: number;
    }) => (
      <>
        <Text testID={`${testID}.stubProps`}>{`${kind}:${capMs}`}</Text>
        <Pressable testID={`${testID}.stubSend`} onPress={() => onUploaded('v1', 3000)}>
          <Text>send</Text>
        </Pressable>
        <Pressable testID={`${testID}.stubCancel`} onPress={onCancel}>
          <Text>cancel</Text>
        </Pressable>
      </>
    ),
  };
});
const mockUpload: {
  onDone: ((asset: { media_id: string }) => void) | null;
  start: jest.Mock;
  cancel: jest.Mock;
  state: unknown;
} = {
  onDone: null,
  start: jest.fn(),
  cancel: jest.fn(),
  state: null,
};
jest.mock('@/lib/use-media-upload', () => ({
  useMediaUpload: (onDone: (asset: { media_id: string }) => void) => {
    mockUpload.onDone = onDone;
    return {
      state: mockUpload.state,
      busy: mockUpload.state !== null,
      start: mockUpload.start,
      cancel: mockUpload.cancel,
      dismiss: jest.fn(),
    };
  },
}));
jest.mock('@/lib/effects', () => ({
  ...jest.requireActual('@/lib/effects'),
  effectsCalls: { list: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
const mockBus = createEventBus();
const mockNotify = jest.fn();
jest.mock('@/lib/realtime/realtime', () => ({
  realtime: () => ({ bus: mockBus, notify: mockNotify }),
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
  unread_count: 1,
  holds_slot: true,
  muted: false,
  read_only_reason: null,
};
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
const plan = (full: boolean) =>
  ({
    role: 'member',
    plan: 'gold',
    is_verified: true,
    is_restricted: false,
    entitlements: { 'chat.full': full },
  }) as never;
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const open = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <ChatScreen />
    </QueryClientProvider>,
  );
  await flush();
};
const emit = async (event: string, data: unknown) => {
  await act(() => mockBus.emit(event, data));
  await flush();
};
const type = async (text: string) => fireEvent.changeText(screen.getByTestId('d9-msg'), text);
const sendNow = async () => {
  await fireEvent.press(screen.getByTestId('chat.send'));
  await flush();
};
const actionsOn = async (id: string) => {
  await fireEvent(screen.getByTestId(`chat.msg.${id}`), 'longPress');
};

// P-1295: the ordinary text size by default (the test renderer's screen says 2, a large size at
// which the composer folds its tools); the large-text tests set their own scale.
const BASE_WINDOW = Dimensions.get('window');
const BASE_SCREEN = Dimensions.get('screen');
const textScale = (fontScale: number) =>
  Dimensions.set({
    window: { ...BASE_WINDOW, fontScale },
    screen: { ...BASE_SCREEN, fontScale },
  });
afterAll(() => Dimensions.set({ window: BASE_WINDOW, screen: BASE_SCREEN }));

beforeEach(() => {
  textScale(1);
  jest.mocked(effectsCalls.list).mockResolvedValue([]);
  jest.clearAllMocks();
  mockBus.clear();
  mockIds = 0;
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  useNetworkStore.setState({ online: true });
  useFlagsStore.getState().reset();
  useConfigStore.setState({ config: null });
  mockNotify.mockResolvedValue({});
  calls.page.mockResolvedValue(pageOf([msg(2, OTHER), msg(1, ME)]));
  calls.read.mockResolvedValue();
  jest.mocked(chatsCalls.conversations).mockResolvedValue({
    items: [ROW],
    next_cursor: null,
    has_more: false,
  });
  jest.mocked(settingsCalls.me).mockResolvedValue({ id: ME } as never);
  jest.mocked(settingsCalls.settings).mockResolvedValue({ data_saver: false } as never);
  jest.mocked(profileCalls.entitlements).mockResolvedValue(plan(true));
});

describe('D9 thread', () => {
  it('shows the messages with sender and time, the name in the header, and reads up to the newest', async () => {
    await open();
    expect(screen.getByTestId('screen.D9')).toBeOnTheScreen();
    expect(screen.getByRole('header')).toHaveTextContent('Amaka');
    expect(screen.getByTestId(`chat.msg.${msg(2, OTHER).id}`).props.accessibilityLabel).toMatch(
      /^Amaka, \d{2}:\d{2}, Message 2$/,
    );
    expect(screen.getByTestId(`chat.msg.${msg(1, ME).id}`).props.accessibilityLabel).toMatch(
      /^You, \d{2}:\d{2}, Message 1$/,
    );
    expect(calls.read).toHaveBeenCalledTimes(1);
    expect(calls.read).toHaveBeenCalledWith(CID, msg(2, OTHER).id);
  });

  it('does not mark read again what is already read', async () => {
    calls.page.mockResolvedValue(
      pageOf([msg(2, OTHER)], {
        participant: { ...pageOf([]).participant, last_read_message_id: msg(2, OTHER).id },
      }),
    );
    await open();
    expect(calls.read).not.toHaveBeenCalled();
  });

  it('an empty thread says hello; a missing one says it is gone, with no retry', async () => {
    calls.page.mockResolvedValue(pageOf([]));
    await open();
    expect(screen.getByTestId('chat.empty')).toHaveTextContent(
      'No messages yet. Say hello to Amaka.',
    );
    await screen.unmount();
    calls.page.mockRejectedValue(problem('not_found', 404));
    await open();
    expect(screen.getByTestId('chat.error')).toHaveTextContent(
      "This chat isn't available any more.",
    );
    expect(screen.queryByTestId('chat.retry')).toBeNull();
  });

  it('earlier messages load with `before`', async () => {
    calls.page.mockImplementation(async (_id, before) =>
      before ? pageOf([msg(0, OTHER)]) : pageOf([msg(2, OTHER)], { next_before: 'b1' }),
    );
    await open();
    await fireEvent.press(screen.getByTestId('chat.earlier'));
    await flush();
    expect(calls.page).toHaveBeenLastCalledWith(CID, 'b1');
    expect(screen.getByTestId(`chat.msg.${msg(0, OTHER).id}`)).toBeOnTheScreen();
    expect(screen.queryByTestId('chat.earlier')).toBeNull();
  });

  it('Gold: "Seen" under my newest message once the other has read it', async () => {
    calls.page.mockResolvedValue(
      pageOf([msg(2, ME), msg(1, OTHER)], {
        read_watermark: { user_id: OTHER, last_read_message_id: null, last_read_at: null },
      }),
    );
    await open();
    expect(
      screen.getByTestId(`chat.time.${msg(2, ME).id}`, { includeHiddenElements: true }),
    ).not.toHaveTextContent(/Seen/);
    await emit('read.updated', {
      conversation_id: CID,
      user_id: OTHER,
      last_read_message_id: msg(2, ME).id,
      last_read_at: new Date(NOW).toISOString(),
    });
    expect(
      screen.getByTestId(`chat.time.${msg(2, ME).id}`, { includeHiddenElements: true }),
    ).toHaveTextContent(/Seen$/);
    expect(screen.getByTestId(`chat.msg.${msg(2, ME).id}`).props.accessibilityLabel).toMatch(
      /, Seen$/,
    );
  });

  it('a warned message from the other member carries the warning; my own does not', async () => {
    calls.page.mockResolvedValue(
      pageOf([
        msg(2, OTHER, { safety_verdict: 'warned' }),
        msg(1, ME, { safety_verdict: 'warned' }),
      ]),
    );
    await open();
    expect(screen.getByTestId(`chat.warned.${msg(2, OTHER).id}`)).toHaveTextContent(
      /may not be safe/,
    );
    expect(screen.queryByTestId(`chat.warned.${msg(1, ME).id}`)).toBeNull();
  });

  it('server lines, kinds not shown yet and deleted messages read as text', async () => {
    calls.page.mockResolvedValue(
      pageOf([
        msg(4, null, { kind: 'system', body: 'You matched' }),
        msg(3, OTHER, { kind: 'voice', body: null }),
        msg(2, OTHER, { body: null, deleted_at: new Date(NOW).toISOString() }),
      ]),
    );
    await open();
    expect(screen.getByTestId(`chat.msg.${msg(4, null).id}`)).toHaveTextContent('You matched');
    expect(screen.getByText('Voice note')).toBeOnTheScreen();
    expect(screen.getByText('Message deleted')).toBeOnTheScreen();
  });
});

describe('D9 sending', () => {
  it('sends with a client id and the reply; the sent message takes the pending one’s place', async () => {
    let finish: (value: never) => void = () => {};
    calls.send.mockReturnValue(new Promise((r) => (finish = r)));
    await flush();
    await open();
    await actionsOn(msg(2, OTHER).id);
    await fireEvent.press(screen.getByTestId('chat.reply'));
    expect(screen.getByTestId('chat.replying')).toHaveTextContent(/^Replying to: Message 2/);
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    await type('  Hello there ');
    await sendNow();
    const sent = {
      clientMsgId: '0190f0f0-0000-7000-8000-000000000001',
      body: 'Hello there',
      replyTo: msg(2, OTHER).id,
    };
    expect(calls.send).toHaveBeenCalledWith(CID, expect.objectContaining(sent));
    expect(screen.getByTestId(`chat.pending.status.${sent.clientMsgId}`)).toHaveTextContent(
      'Sending…',
    );
    expect(screen.getByTestId('d9-msg').props.value).toBe('');
    expect(screen.queryByTestId('chat.replying')).toBeNull();
    await act(async () =>
      finish({
        message: msg(3, ME, { body: 'Hello there', reply_to_id: msg(2, OTHER).id }),
        replayed: false,
      } as never),
    );
    await flush();
    expect(screen.queryByTestId(`chat.pending.${sent.clientMsgId}`)).toBeNull();
    expect(screen.getByTestId(`chat.quote.${msg(3, ME).id}`)).toHaveTextContent('Message 2');
    // The list's own row moves too.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: CONVERSATIONS_KEY });
  });

  it('a send that fails offers Retry, which sends the same client id again', async () => {
    calls.send.mockRejectedValueOnce(problem('internal', 500));
    calls.send.mockResolvedValueOnce({ message: msg(3, ME, { body: 'Hi' }), replayed: true });
    await open();
    await type('Hi');
    await sendNow();
    const key = '0190f0f0-0000-7000-8000-000000000001';
    expect(screen.getByTestId(`chat.pending.status.${key}`)).not.toHaveTextContent('Sending…');
    await fireEvent.press(screen.getByTestId(`chat.retry.${key}`));
    await flush();
    expect(calls.send).toHaveBeenCalledTimes(2);
    expect(calls.send.mock.calls[1]![1]).toMatchObject({ clientMsgId: key, body: 'Hi' });
    expect(screen.queryByTestId(`chat.pending.${key}`)).toBeNull();
    expect(screen.getByTestId(`chat.msg.${msg(3, ME).id}`)).toBeOnTheScreen();
  });

  it('a safety refusal gives the text back with the reason and is never sent again by itself', async () => {
    calls.send.mockRejectedValue(problem('safety_filter', 422));
    await open();
    await type('something');
    await sendNow();
    expect(screen.getByTestId('d9-msg').props.value).toBe('something');
    expect(screen.getByTestId('d9-msg.error')).toBeOnTheScreen();
    expect(screen.queryByTestId('chat.retry.0190f0f0-0000-7000-8000-000000000001')).toBeNull();
    await flush();
    expect(calls.send).toHaveBeenCalledTimes(1);
  });

  it('a conversation no longer live closes the composer; so does the close event', async () => {
    calls.send.mockRejectedValue(problem('conversation_not_live', 409));
    await open();
    await type('Hi');
    await sendNow();
    expect(screen.getByTestId('chat.closed')).toHaveTextContent('This chat has ended.');
    expect(screen.queryByTestId('d9-msg')).toBeNull();
    // ES6 blocked (P-0883): the same words as closed, never a block; Delete, no Try again.
    const key = '0190f0f0-0000-7000-8000-000000000001';
    expect(screen.getByTestId(`chat.pending.status.${key}`)).toHaveTextContent(
      "Not sent. This conversation isn't available any more.",
    );
    expect(screen.queryByTestId(`chat.retry.${key}`)).toBeNull();
    await fireEvent.press(screen.getByTestId(`chat.discard.${key}`));
    expect(screen.queryByTestId(`chat.pending.${key}`)).toBeNull();
    await screen.unmount();
    await open();
    expect(screen.getByTestId('d9-msg')).toBeOnTheScreen();
    client.setQueryData(['discovery', 'spec', CID], { kept: false });
    client.setQueryData(['unrelated'], { kept: true });
    await emit('conversation.closed', { conversation_id: CID, reason: 'blocked' });
    expect(screen.getByTestId('chat.closed')).toHaveTextContent('This chat has ended.');
    // The chat is removed (P-1044, MOD-09 rule 9): what is cached under it goes, the rest stays.
    expect(client.getQueryCache().find({ queryKey: ['discovery', 'spec', CID] })).toBeUndefined();
    expect(client.getQueryData(['unrelated'])).toEqual({ kept: true });
  });

  it('read-only shows the reason; without chat.full the Black Badge line replaces the composer', async () => {
    calls.page.mockResolvedValue(
      pageOf([msg(1, OTHER)], {
        participant: {
          ...pageOf([]).participant,
          state: 'read_only',
          read_only_reason: 'plan_lapsed',
        },
      }),
    );
    await open();
    expect(screen.getByTestId('chat.readOnly')).toHaveTextContent('Read only: your plan has ended');
    await screen.unmount();
    calls.page.mockResolvedValue(pageOf([msg(1, OTHER)]));
    jest.mocked(profileCalls.entitlements).mockResolvedValue(plan(false));
    await open();
    expect(screen.getByTestId('chat.upsell')).toHaveTextContent(/Premium/);
    expect(screen.queryByTestId('d9-msg')).toBeNull();
  });

  it('over chat.message_max_chars the field says so and Send is off', async () => {
    await open();
    await type('x'.repeat(2001));
    expect(screen.getByTestId('d9-msg.error')).toHaveTextContent(/at most 2000 characters/);
    expect(screen.getByTestId('chat.send')).toBeDisabled();
  });

  it('typing: start once while typing, stop on send', async () => {
    calls.send.mockResolvedValue({ message: msg(3, ME), replayed: false });
    await open();
    await type('H');
    await type('He');
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith('typing.start', { conversation_id: CID });
    await sendNow();
    expect(mockNotify).toHaveBeenLastCalledWith('typing.stop', { conversation_id: CID });
  });
});

describe('D9 ES6 and the chat outbox (P-0883)', () => {
  const KEY = '0190f0f0-0000-7000-8000-000000000001';
  let stopSender: () => void = () => undefined;
  beforeEach(() => {
    outbox.clear();
    outbox.setMember(ME);
    useChatOutboxStore.setState({ dropped: [] });
    stopSender = registerChatSender(outbox, calls);
  });
  afterEach(() => {
    stopSender();
    outbox.clear();
  });
  const lost = () =>
    new AppError({
      reason: 'no_connection',
      status: null,
      requestId: null,
      retry: 'backoff',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: null,
    });

  it('offline: a text waits in the outbox and goes once, with its id, when back online', async () => {
    await open();
    await act(async () => useNetworkStore.setState({ online: false }));
    await type('Hi');
    expect(screen.getByTestId('chat.offline')).toHaveTextContent(/send when you're back online/);
    await sendNow();
    expect(calls.send).not.toHaveBeenCalled();
    expect(screen.getByTestId(`chat.pending.status.${KEY}`)).toHaveTextContent('Waiting to send');
    expect(screen.getByTestId('d9-msg').props.value).toBe('');
    calls.send.mockResolvedValue({ message: msg(3, ME, { body: 'Hi' }), replayed: false });
    calls.page.mockResolvedValue(pageOf([msg(3, ME, { body: 'Hi' }), msg(2, OTHER), msg(1, ME)]));
    await act(async () => useNetworkStore.setState({ online: true }));
    await act(async () => void (await outbox.flush()));
    await flush();
    expect(calls.send).toHaveBeenCalledTimes(1);
    expect(calls.send.mock.calls[0]).toEqual([
      CID,
      { clientMsgId: KEY, body: 'Hi', replyTo: null, effectKey: null },
    ]);
    expect(screen.queryByTestId(`chat.pending.${KEY}`)).toBeNull();
    expect(screen.getByTestId(`chat.msg.${msg(3, ME).id}`)).toBeOnTheScreen();
  });

  it('a send that lost the connection waits too; Delete takes it out unsent', async () => {
    // The connection is gone: the send and the outbox's own try both fail, and it stays queued.
    calls.send.mockRejectedValue(lost());
    await open();
    await type('Hi');
    await sendNow();
    expect(screen.getByTestId(`chat.pending.status.${KEY}`)).toHaveTextContent('Waiting to send');
    expect(outbox.pending()).toHaveLength(1);
    expect(outbox.pending()[0]!.id).toBe(KEY);
    await fireEvent.press(screen.getByTestId(`chat.discard.${KEY}`));
    await flush();
    expect(outbox.pending()).toHaveLength(0);
    expect(screen.queryByTestId(`chat.pending.${KEY}`)).toBeNull();
    const tries = calls.send.mock.calls.length;
    await act(async () => void (await outbox.flush()));
    expect(calls.send).toHaveBeenCalledTimes(tries);
  });

  it('offline with photos chosen, Send is off (photos need the network)', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('chat.image.add'));
    await act(async () => mockUpload.onDone?.({ media_id: 'm1' }));
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('chat.send')).toBeDisabled();
  });

  it('restricted: says so, See why opens AS1, no Try again, Delete', async () => {
    calls.send.mockRejectedValue(problem('restricted', 403));
    await open();
    await type('Hi');
    await sendNow();
    expect(screen.getByTestId(`chat.pending.status.${KEY}`)).toHaveTextContent(
      'Not sent. Your account is restricted.',
    );
    expect(screen.queryByTestId(`chat.retry.${KEY}`)).toBeNull();
    await fireEvent.press(screen.getByTestId(`chat.seeWhy.${KEY}`));
    expect(mockRouter.push).toHaveBeenCalledWith('/account/restricted');
    expect(screen.getByTestId(`chat.discard.${KEY}`)).toBeOnTheScreen();
  });

  it('rate limited: Try again waits out the wait, counted down', async () => {
    calls.send.mockRejectedValue(
      new AppError({
        reason: 'rate_limited',
        status: 429,
        requestId: 'req-1',
        retry: 'after',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: 1,
      }),
    );
    await open();
    await type('Hi');
    await sendNow();
    expect(screen.getByTestId(`chat.pending.status.${KEY}`)).toHaveTextContent(
      "Not sent. You're sending too fast. Try again in 1 s.",
    );
    expect(screen.getByTestId(`chat.retry.${KEY}`)).toBeDisabled();
    jest.mocked(Date.now).mockReturnValue(NOW + 1_100);
    await act(() => new Promise((r) => setTimeout(r, 1_100)));
    expect(screen.getByTestId(`chat.pending.status.${KEY}`)).toHaveTextContent('Not sent.');
    expect(screen.getByTestId(`chat.retry.${KEY}`)).toBeEnabled();
  });

  it('other: Try again with the same id, or Delete', async () => {
    calls.send.mockRejectedValueOnce(problem('internal', 500));
    await open();
    await type('Hi');
    await sendNow();
    expect(screen.getByTestId(`chat.retry.${KEY}`)).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId(`chat.discard.${KEY}`));
    expect(screen.queryByTestId(`chat.pending.${KEY}`)).toBeNull();
    expect(calls.send).toHaveBeenCalledTimes(1);
  });

  it('a waiting text the server then refuses for good comes back with why, Try again and Delete', async () => {
    await open();
    await act(async () => useNetworkStore.setState({ online: false }));
    await type('Hi');
    await sendNow();
    calls.send.mockRejectedValueOnce(problem('validation', 422));
    await act(async () => useNetworkStore.setState({ online: true }));
    await act(async () => void (await outbox.flush()));
    await flush();
    expect(screen.getByTestId(`chat.pending.status.${KEY}`)).not.toHaveTextContent(
      'Waiting to send',
    );
    expect(outbox.pending()).toHaveLength(0);
    calls.send.mockResolvedValue({ message: msg(3, ME, { body: 'Hi' }), replayed: false });
    await fireEvent.press(screen.getByTestId(`chat.retry.${KEY}`));
    await flush();
    expect(calls.send).toHaveBeenLastCalledWith(CID, expect.objectContaining({ clientMsgId: KEY }));
    expect(useChatOutboxStore.getState().dropped).toEqual([]);
    expect(screen.queryByTestId(`chat.pending.${KEY}`)).toBeNull();
  });
});

describe('D9 live', () => {
  it('this conversation’s new message, delete and reaction show; another conversation’s do not', async () => {
    await open();
    await emit('message.new', { message: msg(3, OTHER) });
    expect(screen.getByTestId(`chat.msg.${msg(3, OTHER).id}`)).toBeOnTheScreen();
    await emit('message.new', { message: msg(4, OTHER, { conversation_id: OTHER }) });
    expect(screen.queryByTestId(`chat.msg.${msg(4, OTHER).id}`)).toBeNull();
    await emit('message.reaction', {
      conversation_id: CID,
      message_id: msg(3, OTHER).id,
      user_id: OTHER,
      emoji: '😂',
    });
    expect(screen.getByTestId(`chat.reactions.${msg(3, OTHER).id}`)).toHaveTextContent('😂');
    await emit('message.deleted', {
      conversation_id: CID,
      message_id: msg(3, OTHER).id,
      deleted_at: new Date(NOW).toISOString(),
    });
    expect(screen.getByTestId(`chat.msg.${msg(3, OTHER).id}`)).toHaveTextContent('Message deleted');
  });

  it('the other member’s typing shows as a line until their message arrives', async () => {
    await open();
    await emit('typing', { conversation_id: CID, user_id: ME, typing: true });
    expect(screen.queryByTestId('chat.typing')).toBeNull();
    await emit('typing', { conversation_id: CID, user_id: OTHER, typing: true });
    expect(screen.getByTestId('chat.typing')).toHaveTextContent('Amaka is typing…');
    await emit('message.new', { message: msg(3, OTHER) });
    expect(screen.queryByTestId('chat.typing')).toBeNull();
  });
});

describe('D9 message actions', () => {
  it('react, then the same emoji again takes it back', async () => {
    calls.react.mockResolvedValue({
      message_id: msg(2, OTHER).id,
      user_id: ME,
      emoji: '👍',
      created_at: new Date(NOW).toISOString(),
    });
    calls.unreact.mockResolvedValue();
    await open();
    await actionsOn(msg(2, OTHER).id);
    await fireEvent.press(screen.getByTestId('chat.react.👍'));
    await flush();
    expect(calls.react).toHaveBeenCalledWith(msg(2, OTHER).id, '👍');
    expect(screen.getByTestId(`chat.reactions.${msg(2, OTHER).id}`)).toHaveTextContent('👍');
    await actionsOn(msg(2, OTHER).id);
    await fireEvent.press(screen.getByTestId('chat.react.👍'));
    await flush();
    expect(calls.unreact).toHaveBeenCalledWith(msg(2, OTHER).id);
    expect(screen.queryByTestId(`chat.reactions.${msg(2, OTHER).id}`)).toBeNull();
  });

  it('the picker is chat.reaction_set when it is set, else the six', async () => {
    await open();
    await actionsOn(msg(2, OTHER).id);
    expect(screen.getAllByTestId(/^chat\.react\./)).toHaveLength(6);
    await screen.unmount();
    useConfigStore.setState({ config: { config: { 'chat.reaction_set': ['🔥', '🎉'] } } as never });
    await open();
    await actionsOn(msg(2, OTHER).id);
    expect(screen.getAllByTestId(/^chat\.react\./).map((el) => el.props.testID)).toEqual([
      'chat.react.🔥',
      'chat.react.🎉',
    ]);
  });

  it('Copy writes the text to the clipboard and never reads it', async () => {
    await open();
    await actionsOn(msg(2, OTHER).id);
    await fireEvent.press(screen.getByTestId('chat.copy'));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('Message 2');
    expect(Clipboard.getStringAsync).not.toHaveBeenCalled();
  });

  it('Delete is for my own messages, after a confirm', async () => {
    calls.remove.mockResolvedValue();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await open();
    await actionsOn(msg(2, OTHER).id);
    expect(screen.queryByTestId('chat.delete')).toBeNull();
    await fireEvent.press(screen.getByTestId('chat.actionsClose'));
    await actionsOn(msg(1, ME).id);
    await fireEvent.press(screen.getByTestId('chat.delete'));
    expect(calls.remove).not.toHaveBeenCalled();
    const buttons = alert.mock.calls[0]![2]!;
    await act(async () => buttons.find((b) => b.style === 'destructive')!.onPress!());
    await flush();
    expect(calls.remove).toHaveBeenCalledWith(msg(1, ME).id);
    expect(screen.getByTestId(`chat.msg.${msg(1, ME).id}`)).toHaveTextContent('Message deleted');
  });

  it('a refused action says why', async () => {
    calls.react.mockRejectedValue(problem('rate_limited', 429));
    await open();
    await actionsOn(msg(2, OTHER).id);
    await fireEvent.press(screen.getByTestId('chat.react.❤️'));
    await flush();
    expect(screen.getByTestId('chat.actionFailed')).toBeOnTheScreen();
  });
});

describe('D9 options', () => {
  it('Report and Block open H3 and H4 for the other member, from the chats list’s row', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('chat.options'));
    expect(screen.getByTestId('chat.options').props.accessibilityLabel).toBe('Options for Amaka');
    await fireEvent.press(screen.getByTestId('chat.report'));
    expect(mockRouter.push).toHaveBeenLastCalledWith({
      pathname: '/report/[userId]',
      params: { userId: OTHER, context: 'chat_actions' },
    });
    await fireEvent.press(screen.getByTestId('chat.options'));
    await fireEvent.press(screen.getByTestId('chat.block'));
    expect(mockRouter.push).toHaveBeenLastCalledWith({
      pathname: '/block/[userId]',
      params: { userId: OTHER, surface: 'chat_actions' },
    });
  });

  it('the call button only while calls are on; then it opens MF4, named for the member', async () => {
    await open();
    expect(screen.queryByTestId('chat.call')).toBeNull();
    await screen.unmount();
    useFlagsStore.getState().setFlags({ 'calls.enabled': true });
    await open();
    expect(screen.getByTestId('chat.call').props.accessibilityLabel).toBe('Call Amaka');
    await fireEvent.press(screen.getByTestId('chat.call'));
    expect(mockRouter.push).toHaveBeenCalledWith(`/call/${CID}`);
  });

  it('Details opens D10, labelled with the name', async () => {
    await open();
    expect(screen.getByTestId('chat.details').props.accessibilityLabel).toBe(
      'Chat details for Amaka',
    );
    await fireEvent.press(screen.getByTestId('chat.details'));
    expect(mockRouter.push).toHaveBeenCalledWith(`/chat/${CID}/details`);
  });

  it('the thread names the other member (P-0837): name, verified mark, Report and Block, with no list row', async () => {
    jest
      .mocked(chatsCalls.conversations)
      .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    const TUNDE = '0190f0f0-0000-7000-8000-0000000000e9';
    calls.page.mockResolvedValue(
      pageOf([msg(2, OTHER)], {
        other: { user_id: TUNDE, nickname: 'Tunde', photo_url: null, is_verified: true },
      }),
    );
    await open();
    expect(screen.getByRole('header')).toHaveTextContent('Tunde');
    expect(screen.getByTestId('chat.verified')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('chat.options'));
    await fireEvent.press(screen.getByTestId('chat.report'));
    expect(mockRouter.push).toHaveBeenLastCalledWith({
      pathname: '/report/[userId]',
      params: { userId: TUNDE, context: 'chat_actions' },
    });
  });

  it('an unverified member has no verified mark', async () => {
    calls.page.mockResolvedValue(
      pageOf([msg(2, OTHER)], {
        other: { user_id: OTHER, nickname: 'Amaka', photo_url: null, is_verified: false },
      }),
    );
    await open();
    expect(screen.getByRole('header')).toHaveTextContent('Amaka');
    expect(screen.queryByTestId('chat.verified')).toBeNull();
  });

  it('without the row (GAP-MOD08-63) the name is a placeholder and there are no options', async () => {
    jest
      .mocked(chatsCalls.conversations)
      .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    await open();
    expect(screen.getByRole('header')).toHaveTextContent('Member unavailable');
    expect(screen.queryByTestId('chat.options')).toBeNull();
  });
});

describe('D9 photos (P-0817)', () => {
  const addPhoto = async (mediaId: string) => {
    await fireEvent.press(screen.getByTestId('chat.image.add'));
    expect(mockUpload.start).toHaveBeenLastCalledWith('chat_image');
    await act(async () => mockUpload.onDone?.({ media_id: mediaId }));
  };
  const photo = (n: number, url: string | null) => ({
    id: `0190f0f0-0000-7000-8000-0000000aa00${n}`,
    media_id: `0190f0f0-0000-7000-8000-0000000bb00${n}`,
    position: n,
    url,
    url_expires_at: null,
    duration_ms: null,
  });

  it('photos are added one at a time, removable, and sent as one image message without a caption', async () => {
    calls.send.mockResolvedValue({
      message: msg(3, ME, { kind: 'image', body: null }),
      replayed: false,
    });
    await open();
    expect(screen.getByTestId('chat.send')).toBeDisabled();
    await addPhoto('m1');
    await addPhoto('m2');
    await addPhoto('m3');
    await fireEvent.press(screen.getByTestId('chat.image.1'));
    expect(screen.queryByTestId('chat.image.2')).toBeNull();
    expect(screen.getByTestId('chat.send')).toBeEnabled();
    await sendNow();
    expect(calls.send).toHaveBeenCalledWith(
      CID,
      expect.objectContaining({ body: '', images: ['m1', 'm3'] }),
    );
    expect(screen.queryByTestId('chat.images')).toBeNull();
  });

  it('P-1185: a photo under way can be stopped from its row', async () => {
    mockUpload.state = { phase: 'uploading', progress: 0.3 };
    try {
      await open();
      await fireEvent.press(screen.getByTestId('pm1.upload.cancel'));
      expect(mockUpload.cancel).toHaveBeenCalledTimes(1);
    } finally {
      mockUpload.state = null;
    }
  });

  it('the photo limit stops more being added', async () => {
    useConfigStore.setState({ config: { config: { 'chat.images_per_message_max': 2 } } as never });
    await open();
    await addPhoto('m1');
    await addPhoto('m2');
    expect(screen.getByTestId('chat.image.add')).toBeDisabled();
    expect(screen.getByTestId('chat.image.full')).toHaveTextContent(/up to 2 photos/);
  });

  it('a photo still processing: the same send is tried again, then left to the member', async () => {
    const processing = new AppError({
      reason: 'media_not_ready',
      status: 409,
      requestId: 'req-1',
      retry: 'backoff',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: null,
    });
    calls.send.mockRejectedValue(processing);
    await open();
    await addPhoto('m1');
    await sendNow();
    for (let i = 0; i < 5; i += 1) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(calls.send).toHaveBeenCalledTimes(3);
    const ids = calls.send.mock.calls.map(([, item]) => item.clientMsgId);
    expect(new Set(ids).size).toBe(1);
    const key = ids[0]!;
    expect(screen.getByTestId(`chat.pending.status.${key}`)).toHaveTextContent(
      /still being checked/,
    );
    calls.send.mockResolvedValue({
      message: msg(3, ME, { kind: 'image', body: null }),
      replayed: false,
    });
    await fireEvent.press(screen.getByTestId(`chat.retry.${key}`));
    await flush();
    expect(calls.send.mock.calls.at(-1)![1]).toMatchObject({ clientMsgId: key, images: ['m1'] });
    expect(screen.queryByTestId(`chat.pending.${key}`)).toBeNull();
  });

  it('a 422 on the photos is final: sent once, not tried again (P-0865)', async () => {
    calls.send.mockRejectedValue(
      new AppError({
        reason: 'validation',
        status: 422,
        requestId: 'req-1',
        retry: 'never',
        fields: [{ path: 'attachments.0', code: 'invalid_format', message: 'x' }],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await open();
    await addPhoto('m1');
    await sendNow();
    for (let i = 0; i < 5; i += 1) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(calls.send).toHaveBeenCalledTimes(1);
    const key = calls.send.mock.calls[0]![1].clientMsgId;
    expect(screen.getByTestId(`chat.pending.status.${key}`)).not.toHaveTextContent(
      /still being checked/,
    );
  });

  it('a text send never waits for photos, even on an attachments refusal', async () => {
    calls.send.mockRejectedValue(
      new AppError({
        reason: 'validation',
        status: 422,
        requestId: 'req-1',
        retry: 'never',
        fields: [{ path: 'attachments', code: 'invalid_format', message: 'x' }],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await open();
    await type('Hi');
    await sendNow();
    for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(calls.send).toHaveBeenCalledTimes(1);
  });

  it('an image message shows its photos in order with the caption; a missing one says so', async () => {
    calls.page.mockResolvedValue(
      pageOf([
        msg(2, OTHER, {
          kind: 'image',
          body: 'At the beach',
          attachments: [photo(1, null), photo(0, 'https://media.example.test/a.jpg')],
        }),
      ]),
    );
    await open();
    const order = screen
      .getAllByTestId(/^chat\.photo\.(none\.)?0190/)
      .map((el) => el.props.testID as string);
    expect(order).toEqual([
      `chat.photo.${photo(0, null).id}`,
      `chat.photo.none.${photo(1, null).id}`,
    ]);
    expect(screen.getByTestId(`chat.photo.${photo(0, null).id}`).props.source).toEqual([
      { uri: 'https://media.example.test/a.jpg' },
    ]);
    expect(screen.getByTestId(`chat.photo.${photo(0, null).id}`).props.accessibilityLabel).toBe(
      'Photo 1 of 2 from Amaka',
    );
    expect(screen.getByTestId(`chat.photo.none.${photo(1, null).id}`)).toHaveTextContent(
      'Photo not available',
    );
    expect(screen.getByTestId(`chat.msg.${msg(2, OTHER).id}`)).toHaveTextContent(/At the beach/);
  });

  it('with data saver photos load on tap; a photo that fails to load reads the thread again', async () => {
    jest.mocked(settingsCalls.settings).mockResolvedValue({ data_saver: true } as never);
    calls.page.mockResolvedValue(
      pageOf([
        msg(2, OTHER, {
          kind: 'image',
          body: null,
          attachments: [photo(0, 'https://media.example.test/a.jpg')],
        }),
      ]),
    );
    await open();
    expect(screen.queryByTestId(`chat.photo.${photo(0, null).id}`)).toBeNull();
    await fireEvent.press(screen.getByTestId(`chat.photo.load.${photo(0, null).id}`));
    const image = screen.getByTestId(`chat.photo.${photo(0, null).id}`);
    const reads = calls.page.mock.calls.length;
    await act(async () => image.props.onError({ nativeEvent: { error: 'failed' } }));
    await flush();
    expect(calls.page.mock.calls.length).toBeGreaterThan(reads);
  });
});

describe('D9 voice notes (P-0863)', () => {
  const VOICE = (url: string | null, durationMs: number | null = null) => ({
    id: '0190f0f0-0000-7000-8000-0000000aa0f1',
    media_id: '0190f0f0-0000-7000-8000-0000000bb0f1',
    position: 0,
    url,
    url_expires_at: null,
    duration_ms: durationMs,
  });

  it('the recorder is for chat_voice, capped by chat.voice_max_seconds (60 s unless set)', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('chat.voice.open'));
    expect(screen.getByTestId('chat.voice.stubProps')).toHaveTextContent('chat_voice:60000');
    await screen.unmount();
    useConfigStore.setState({ config: { config: { 'chat.voice_max_seconds': 90 } } as never });
    await open();
    await fireEvent.press(screen.getByTestId('chat.voice.open'));
    expect(screen.getByTestId('chat.voice.stubProps')).toHaveTextContent('chat_voice:90000');
    useConfigStore.setState({ config: null });
  });

  it('a recorded note is sent as a voice message; cancelling goes back to the composer', async () => {
    calls.send.mockResolvedValue({
      message: msg(3, ME, { kind: 'voice', body: null }),
      replayed: false,
    });
    await open();
    await fireEvent.press(screen.getByTestId('chat.voice.open'));
    await fireEvent.press(screen.getByTestId('chat.voice.stubCancel'));
    expect(screen.getByTestId('chat.voice.open')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('chat.voice.open'));
    await fireEvent.press(screen.getByTestId('chat.voice.stubSend'));
    await flush();
    expect(calls.send).toHaveBeenCalledWith(
      CID,
      expect.objectContaining({ voice: 'v1', body: '' }),
    );
    expect(screen.getByTestId('chat.voice.open')).toBeOnTheScreen();
  });

  it('a note still processing is sent again with the same ids, then left to the member', async () => {
    calls.send.mockRejectedValue(
      new AppError({
        reason: 'media_not_ready',
        status: 409,
        requestId: 'req-1',
        retry: 'backoff',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await open();
    await fireEvent.press(screen.getByTestId('chat.voice.open'));
    await fireEvent.press(screen.getByTestId('chat.voice.stubSend'));
    for (let i = 0; i < 5; i += 1) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(calls.send).toHaveBeenCalledTimes(3);
    const key = calls.send.mock.calls[0]![1].clientMsgId;
    expect(screen.getByTestId(`chat.pending.voice.${key}`)).toBeOnTheScreen();
    expect(screen.getByTestId(`chat.pending.status.${key}`)).toHaveTextContent(
      /voice note is still being checked/,
    );
  });

  it('a voice message plays from its address, named for the sender; none says so', async () => {
    calls.page.mockResolvedValue(
      pageOf([
        msg(3, OTHER, {
          kind: 'voice',
          body: null,
          attachments: [VOICE('https://m.example.test/n.m4a', 4_200)],
        }),
        msg(2, OTHER, { kind: 'voice', body: null, attachments: [VOICE(null)] }),
      ]),
    );
    await open();
    // Its length from the attachment's duration_ms (P-0862); none known, none shown.
    expect(screen.getByTestId(`chat.voice.${msg(3, OTHER).id}`)).toHaveTextContent(
      /^Voice note, 0:05/,
    );
    expect(screen.getByTestId(`chat.voice.${msg(2, OTHER).id}.none`)).not.toHaveTextContent(
      /\d:\d/,
    );
    expect(screen.getByTestId(`chat.voice.${msg(3, OTHER).id}.play`).props.accessibilityLabel).toBe(
      "Play Amaka's voice note",
    );
    expect(screen.getByTestId(`chat.voice.${msg(2, OTHER).id}.none`)).toHaveTextContent(
      /not available/,
    );
  });
});

describe('D9 message effects (P-0836)', () => {
  const fx = (key: string, min: 'CLASSIC' | 'SUPER') => ({
    key,
    label_key: `fx.${key}`,
    animation_ref: `lottie/${key}`,
    plays_once: true,
    min_role: min,
  });
  const premium = (effects: boolean) =>
    ({
      role: 'CLASSIC',
      plan: 'premium',
      is_verified: true,
      is_restricted: false,
      entitlements: { 'chat.full': true, 'chat.message_effects': effects },
    }) as never;
  beforeEach(() => {
    jest
      .mocked(effectsCalls.list)
      .mockResolvedValue([fx('confetti', 'CLASSIC'), fx('spotlight', 'SUPER')]);
  });

  it('no effects without chat.message_effects', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(premium(false));
    await open();
    expect(screen.queryByTestId('chat.effects')).toBeNull();
  });

  it('the tray offers only what the role meets; the picked effect goes with the message and plays once', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(premium(true));
    calls.send.mockResolvedValue({
      message: msg(3, ME, { body: 'Yay', effect_key: 'confetti' }),
      replayed: false,
    });
    await open();
    await fireEvent.press(screen.getByTestId('chat.effects'));
    expect(screen.getByTestId('chat.effect.pick.confetti')).toBeOnTheScreen();
    expect(screen.queryByTestId('chat.effect.pick.spotlight')).toBeNull();
    await fireEvent.press(screen.getByTestId('chat.effect.pick.confetti'));
    expect(screen.getByTestId('chat.effects')).toHaveTextContent('Effect: Confetti');
    await type('Yay');
    await sendNow();
    expect(calls.send).toHaveBeenCalledWith(
      CID,
      expect.objectContaining({ effectKey: 'confetti' }),
    );
    expect(
      screen.getByTestId('chat.effect.playing.confetti', { includeHiddenElements: true }),
    ).toBeOnTheScreen();
    expect(screen.getByTestId(`chat.effect.${msg(3, ME).id}`)).toHaveTextContent('✨ Confetti');
    expect(screen.getByTestId('chat.effects')).toHaveTextContent('Add an effect');
  });

  it('a live message with an effect plays; history only shows the tag', async () => {
    calls.page.mockResolvedValue(pageOf([msg(2, OTHER, { effect_key: 'confetti' })]));
    await open();
    expect(screen.getByTestId(`chat.effect.${msg(2, OTHER).id}`)).toHaveTextContent('✨ Confetti');
    expect(
      screen.queryByTestId('chat.effect.playing.confetti', { includeHiddenElements: true }),
    ).toBeNull();
    await act(async () =>
      mockBus.emit('message.new', { message: msg(3, OTHER, { effect_key: 'confetti' }) }),
    );
    await flush();
    expect(
      screen.getByTestId('chat.effect.playing.confetti', { includeHiddenElements: true }),
    ).toBeOnTheScreen();
  });

  it('plays once per message: the socket echoing my sent message does not play it again', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(premium(true));
    const sent = msg(3, ME, { body: 'Yay', effect_key: 'confetti' });
    calls.send.mockResolvedValue({ message: sent, replayed: false });
    await open();
    await fireEvent.press(screen.getByTestId('chat.effects'));
    await fireEvent.press(screen.getByTestId('chat.effect.pick.confetti'));
    await type('Yay');
    await sendNow();
    await act(() => new Promise((r) => setTimeout(r, 1600)));
    expect(
      screen.queryByTestId('chat.effect.playing.confetti', { includeHiddenElements: true }),
    ).toBeNull();
    await act(async () => mockBus.emit('message.new', { message: sent }));
    await flush();
    expect(
      screen.queryByTestId('chat.effect.playing.confetti', { includeHiddenElements: true }),
    ).toBeNull();
  });

  it('another conversation’s effect does not play here', async () => {
    await open();
    await act(async () =>
      mockBus.emit('message.new', {
        message: msg(4, OTHER, { effect_key: 'confetti', conversation_id: OTHER }),
      }),
    );
    await flush();
    expect(
      screen.queryByTestId('chat.effect.playing.confetti', { includeHiddenElements: true }),
    ).toBeNull();
  });

  it('an effect no longer available gives the message back without it and reads the catalogue again', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(premium(true));
    calls.send.mockRejectedValue(
      new AppError({
        reason: 'validation',
        status: 422,
        requestId: 'req-1',
        retry: 'never',
        fields: [{ path: 'effect_key', code: 'invalid_format', message: 'x' }],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await open();
    const reads = jest.mocked(effectsCalls.list).mock.calls.length;
    await fireEvent.press(screen.getByTestId('chat.effects'));
    await fireEvent.press(screen.getByTestId('chat.effect.pick.confetti'));
    await type('Yay');
    await sendNow();
    expect(screen.getByTestId('d9-msg').props.value).toBe('Yay');
    expect(screen.getByTestId('d9-msg.error')).toHaveTextContent(/isn't available/);
    expect(screen.getByTestId('chat.effects')).toHaveTextContent('Add an effect');
    expect(jest.mocked(effectsCalls.list).mock.calls.length).toBeGreaterThan(reads);
  });
});

// P-1249 (TRX-1023): on an iPhone SE (375 x 667) with the keyboard up, the composer's three
// stacked rows (effect, voice note, photo), the field and Send took all the room above the
// keyboard, and the thread had none. With the keyboard up they fold into one row of icon buttons.
describe('P-1249: the composer while the keyboard is up', () => {
  const keyboard = () => {
    const handlers: { event: string; handler: () => void }[] = [];
    jest.spyOn(Keyboard, 'addListener').mockImplementation(((
      event: string,
      handler: () => void,
    ) => {
      const entry = { event, handler };
      handlers.push(entry);
      return {
        remove: () => handlers.splice(handlers.indexOf(entry), 1),
      } as unknown as ReturnType<typeof Keyboard.addListener>;
    }) as typeof Keyboard.addListener);
    // iOS says `will`, Android `did`: both are sent, whichever the test platform listens for.
    return (change: 'Show' | 'Hide') =>
      act(() => {
        for (const { event, handler } of [...handlers]) {
          if (event === `keyboardWill${change}` || event === `keyboardDid${change}`) handler();
        }
      });
  };

  it('folds the tools into one row of labelled 44 pt icon buttons, and unfolds them when it goes', async () => {
    jest.mocked(effectsCalls.list).mockResolvedValue([]);
    // A large text size (2): Send joins the row too. The full rows with the keyboard down are
    // checked at the ordinary size, below.
    textScale(2);
    const emit = keyboard();
    await open();
    // Keyboard down at a large text size: folded too (P-1295), Send stays a full button.
    expect(screen.getByTestId('chat.tools')).toBeOnTheScreen();
    await emit('Show');
    const row = screen.getByTestId('chat.tools');
    expect(row).toBeOnTheScreen();
    // Text scale 2 (large): Send is in the row too (P-1249, the SE at XXXL).
    for (const [id, label] of [
      ['chat.voice.open', 'Voice note'],
      ['chat.image.add', 'Add a photo'],
      ['chat.send', 'Send'],
    ] as const) {
      const tool = screen.getByTestId(id);
      expect(tool.props.accessibilityLabel).toBe(label);
      expect(tool.props.accessibilityRole).toBe('button');
      const style = StyleSheet.flatten(tool.props.style) ?? {};
      expect(style.minWidth).toBeGreaterThanOrEqual(44);
      expect(style.minHeight).toBeGreaterThanOrEqual(44);
    }
    // Send is disabled with nothing typed: a second cue besides the colour (reviewer, #1200).
    expect(StyleSheet.flatten(screen.getByTestId('chat.send').props.style)?.opacity).toBe(0.4);
    expect(StyleSheet.flatten(screen.getByTestId('chat.voice.open').props.style)?.opacity).toBe(1);
    // No full-width rows any more: their words are labels only.
    expect(screen.queryByText('Voice note')).toBeNull();
    expect(screen.queryByText('Add a photo')).toBeNull();
    // Still reachable: the voice note opens from the folded row.
    await fireEvent.press(screen.getByTestId('chat.voice.open'));
    expect(screen.queryByTestId('chat.tools')).toBeNull();
    await emit('Hide');
    expect(screen.queryByTestId('chat.tools')).toBeNull();
  });
});

// P-1295 (TRX-1069): at about 1.5x text on an iPhone SE and a 16 Plus, the header's Options went
// past the right edge. From LARGE_TEXT_SCALE the actions take a second row; below it, one row.
describe('P-1295: the chat header at large text', () => {
  it('puts the actions in their own row from the large text scale, and keeps one row below it', async () => {
    const window = Dimensions.get('window');
    const screenSize = Dimensions.get('screen');
    const scale = (fontScale: number) =>
      act(() =>
        Dimensions.set({ window: { ...window, fontScale }, screen: { ...screenSize, fontScale } }),
      );
    try {
      await scale(2);
      await open();
      const actions = await screen.findByTestId('chat.headerActions');
      expect(within(actions).getByTestId('chat.details')).toBeOnTheScreen();
      expect(within(actions).getByTestId('chat.options')).toBeOnTheScreen();
      expect(within(actions).queryByTestId('chat.back')).toBeNull();
      await scale(1);
      expect(screen.queryByTestId('chat.headerActions')).toBeNull();
      expect(
        within(screen.getByTestId('chat.header')).getByTestId('chat.options'),
      ).toBeOnTheScreen();
    } finally {
      await act(() => Dimensions.set({ window, screen: screenSize }));
    }
  });
});

describe('P-1295: the composer at large text, keyboard down', () => {
  it('keeps the tools folded in one row, and unfolds them at the ordinary size', async () => {
    textScale(2);
    await open();
    expect(await screen.findByTestId('chat.tools')).toBeOnTheScreen();
    expect(screen.queryByText('Voice note')).toBeNull();
    // Send stays a full button with the keyboard down.
    expect(within(screen.getByTestId('chat.tools')).queryByTestId('chat.send')).toBeNull();
    await act(() => textScale(1));
    expect(screen.queryByTestId('chat.tools')).toBeNull();
    expect(screen.getByText('Voice note')).toBeOnTheScreen();
  });
});

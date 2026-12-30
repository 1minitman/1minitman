import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import { Alert } from 'react-native';
import GroupRoomScreen from '@/app/group/[id]';
import { useConfigStore } from '@/lib/config';
import { AppError } from '@/lib/errors';
import { groupRoomCalls } from '@/lib/group-room';
import {
  GID,
  ME,
  NOW,
  OTHER,
  detail,
  gmsg,
  membership,
  messagesPage,
} from '@/lib/group-room.test-support';
import { useNetworkStore } from '@/lib/network';
import { profileCalls } from '@/lib/profile';
import { createEventBus } from '@/lib/realtime/event-bus';
import { settingsCalls } from '@/lib/settings';

// MOD-12-MOB-03 (P-0868): D13 against a stand-in API, socket, router and clipboard.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ id: '0190f0f0-0000-7000-8000-00000000a001' }),
  useFocusEffect: jest.fn(),
  Stack: { Screen: () => null },
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(), getStringAsync: jest.fn() }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-audio', () => ({
  useAudioPlayer: () => ({ play: jest.fn(), pause: jest.fn(), seekTo: jest.fn(async () => {}) }),
  useAudioPlayerStatus: () => ({ playing: false }),
}));
let mockIds = 0;
jest.mock('@/lib/id', () => ({
  uuidv7: () => `0190f0f0-0000-7000-8000-00000000d${String((mockIds += 1)).padStart(3, '0')}`,
}));
jest.mock('@/lib/group-room', () => ({
  ...jest.requireActual('@/lib/group-room'),
  groupRoomCalls: {
    detail: jest.fn(),
    messages: jest.fn(),
    pinned: jest.fn(),
    send: jest.fn(),
    remove: jest.fn(),
    react: jest.fn(),
    unreact: jest.fn(),
    read: jest.fn(),
    join: jest.fn(),
  },
}));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn(), settings: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
const mockBus = createEventBus();
jest.mock('@/lib/realtime/realtime', () => ({
  realtime: () => ({ bus: mockBus, send: jest.fn() }),
  useRealtimePoll: () => false,
}));

const calls = jest.mocked(groupRoomCalls);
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
const plan = (entitlements: Record<string, unknown>) =>
  ({
    role: 'CLASSIC',
    plan: 'premium',
    is_verified: true,
    is_restricted: false,
    entitlements,
  }) as never;
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const open = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(
    <QueryClientProvider client={client}>
      <GroupRoomScreen />
    </QueryClientProvider>,
  );
  await flush();
};
const emit = async (event: string, data: unknown) => {
  await act(() => mockBus.emit(event, data));
  await flush();
};
const sendText = async (text: string) => {
  await fireEvent.changeText(screen.getByTestId('d13-msg'), text);
  await fireEvent.press(screen.getByTestId('group.send'));
  await flush();
};
const actionsOn = async (n: number) => {
  await fireEvent(screen.getByTestId(`group.msg.${gmsg(n, OTHER).id}`), 'longPress');
};
const setConfig = (config: Record<string, unknown>) =>
  useConfigStore.setState({ config: { config } } as never);

afterEach(() => client?.clear());
beforeEach(() => {
  jest.clearAllMocks();
  mockBus.clear();
  mockIds = 0;
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  useNetworkStore.setState({ online: true });
  useConfigStore.setState({ config: null });
  calls.detail.mockResolvedValue(detail());
  calls.messages.mockResolvedValue(messagesPage([gmsg(3, OTHER), gmsg(2, ME), gmsg(1, null)]));
  calls.pinned.mockResolvedValue([]);
  calls.read.mockResolvedValue();
  jest.mocked(settingsCalls.me).mockResolvedValue({ id: ME } as never);
  jest.mocked(profileCalls.entitlements).mockResolvedValue(plan({ 'groups.post': true }));
});

describe('D13 a member in the room', () => {
  it('names the group; each message reads as one item; a server line; reads up to the newest', async () => {
    calls.messages.mockResolvedValue(
      messagesPage([gmsg(3, OTHER), gmsg(2, ME), gmsg(1, null, { meetup_id: GID })]),
    );
    await open();
    expect(screen.getByTestId('screen.D13')).toBeOnTheScreen();
    expect(screen.getByRole('header')).toHaveTextContent('Lagos Readers');
    expect(screen.getByTestId('group.subtitle')).toHaveTextContent(/^Books · 12 members/);
    expect(screen.getByTestId(`group.msg.${gmsg(3, OTHER).id}`).props.accessibilityLabel).toMatch(
      /^Amaka, \d{2}:\d{2}, Message 3$/,
    );
    expect(
      screen.getByTestId(`group.sender.${gmsg(3, OTHER).id}`, { includeHiddenElements: true }),
    ).toHaveTextContent('Amaka');
    expect(
      screen.queryByTestId(`group.sender.${gmsg(2, ME).id}`, { includeHiddenElements: true }),
    ).toBeNull();
    expect(screen.getByTestId(`group.msg.${gmsg(1, null).id}`)).toHaveTextContent(
      'A meet-up was shared',
    );
    // The newest message not the viewer's (the server line is older than 3).
    expect(calls.read).toHaveBeenCalledTimes(1);
    expect(calls.read).toHaveBeenCalledWith(GID, gmsg(3, OTHER).id);
  });

  it('does not read again when nothing is unread', async () => {
    calls.detail.mockResolvedValue(
      detail({
        my: membership({ unread_count: 0, last_read_at: gmsg(3, OTHER).created_at }),
      }),
    );
    await open();
    expect(calls.read).not.toHaveBeenCalled();
  });

  it('the pinned strip shows pinned messages, not deleted ones', async () => {
    calls.pinned.mockResolvedValue([
      gmsg(5, OTHER, { is_pinned: true, body: 'Meet at noon' }),
      gmsg(4, OTHER, { is_pinned: true, deleted_at: '2026-12-23T10:00:00.000Z', body: null }),
    ]);
    await open();
    expect(screen.getByTestId('group.pinned')).toBeOnTheScreen();
    expect(screen.getByTestId(`group.pinned.${gmsg(5, OTHER).id}`)).toHaveTextContent(
      'Amaka: Meet at noon',
    );
    expect(screen.queryByTestId(`group.pinned.${gmsg(4, OTHER).id}`)).toBeNull();
  });

  it('sends with a client id, as a reply when chosen; the stored message replaces it', async () => {
    calls.send.mockResolvedValue(gmsg(10, ME, { body: 'Hello all' }));
    await open();
    await actionsOn(3);
    await fireEvent.press(screen.getByTestId('group.reply'));
    expect(screen.getByTestId('group.replying')).toHaveTextContent(/Message 3/);
    await sendText('  Hello all ');
    expect(calls.send).toHaveBeenCalledWith(GID, {
      clientMsgId: '0190f0f0-0000-7000-8000-00000000d001',
      body: 'Hello all',
      replyTo: gmsg(3, OTHER).id,
      status: 'sending',
      error: null,
    });
    expect(screen.getByTestId(`group.msg.${gmsg(10, ME).id}`)).toHaveTextContent('Hello all');
    expect(screen.queryByTestId('group.replying')).toBeNull();
  });

  it('a failed send keeps the message with Retry, which sends the same client id', async () => {
    calls.send.mockRejectedValueOnce(problem('internal', 500));
    await open();
    await sendText('Hi');
    const key = '0190f0f0-0000-7000-8000-00000000d001';
    expect(screen.getByTestId(`chat.pending.status.${key}`)).toBeOnTheScreen();
    calls.send.mockResolvedValue(gmsg(10, ME, { body: 'Hi' }));
    await fireEvent.press(screen.getByTestId(`chat.retry.${key}`));
    await flush();
    expect(calls.send.mock.calls.map(([, sent]) => sent.clientMsgId)).toEqual([key, key]);
    expect(screen.queryByTestId(`chat.pending.${key}`)).toBeNull();
  });

  it('P-1184: a failed message can be deleted, and is never sent', async () => {
    calls.send.mockRejectedValueOnce(problem('internal', 500));
    await open();
    await sendText('Hi');
    const key = '0190f0f0-0000-7000-8000-00000000d001';
    expect(screen.getByTestId(`chat.pending.status.${key}`)).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId(`chat.discard.${key}`));
    await flush();
    expect(screen.queryByTestId(`chat.pending.${key}`)).toBeNull();
    expect(calls.send).toHaveBeenCalledTimes(1);
  });

  it('a safety_filter refusal gives the text back, never sent again by itself', async () => {
    calls.send.mockRejectedValue(problem('safety_filter', 422));
    await open();
    await sendText('Call me on');
    expect(calls.send).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('d13-msg').props.value).toBe('Call me on');
    expect(calls.detail).toHaveBeenCalledTimes(1);
  });

  it('a plan refusal gives the text back with the upsell and reads the group again', async () => {
    calls.send.mockRejectedValue(problem('entitlement', 403));
    await open();
    await sendText('Hi');
    expect(screen.getByTestId('d13-msg').props.value).toBe('Hi');
    expect(screen.getByText('Posting in groups needs Premium.')).toBeOnTheScreen();
    expect(calls.detail).toHaveBeenCalledTimes(2);
  });

  // P-1013 (TRX-789) M7: as D9 (ES6), a 429 is rate_limited with Try again off until the wait ends.
  it('a rate-limited send says so and keeps Try again off for the wait', async () => {
    calls.send.mockRejectedValueOnce(
      new AppError({
        reason: 'rate_limited',
        status: 429,
        requestId: 'req-1',
        retry: 'after',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: 30,
      }),
    );
    await open();
    await sendText('Hi');
    const key = '0190f0f0-0000-7000-8000-00000000d001';
    expect(screen.getByTestId(`chat.pending.status.${key}`)).toHaveTextContent(
      "Not sent. You're sending too fast. Try again in 30 s.",
    );
    expect(screen.getByTestId(`chat.retry.${key}`)).toBeDisabled();
    await screen.unmount();
  });

  // P-1013 (TRX-789) M7 and M6: a send refused as groups off reads the group again, which then
  // shows it as not available, with no Try again and no Retry.
  it('a send refused as feature_disabled reads the group again and shows it unavailable', async () => {
    await open();
    calls.send.mockRejectedValueOnce(problem('feature_disabled', 404));
    calls.detail.mockRejectedValue(problem('feature_disabled', 404));
    await sendText('Hi');
    await flush();
    expect(calls.detail).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('group.error')).toHaveTextContent("This group isn't available.");
    expect(screen.queryByTestId('group.retry')).toBeNull();
    expect(screen.queryByTestId('d13-msg')).toBeNull();
  });

  // P-1013 (TRX-789) M8: entitlements not read yet are never the Premium upsell.
  it('while entitlements load the composer waits; a failed read shows the error with Retry', async () => {
    let finish: (value: unknown) => void = () => {};
    jest
      .mocked(profileCalls.entitlements)
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)) as never);
    await open();
    expect(screen.getByTestId('group.entitlementsLoading')).toBeOnTheScreen();
    expect(screen.queryByText('Posting in groups needs Premium.')).toBeNull();
    await act(async () => finish(plan({ 'groups.post': true })));
    await flush();
    expect(screen.getByTestId('d13-msg')).toBeOnTheScreen();
    await screen.unmount();

    jest
      .mocked(profileCalls.entitlements)
      .mockRejectedValueOnce(problem('dependency_unavailable', 503));
    await open();
    expect(screen.getByTestId('group.entitlementsError')).toHaveTextContent(
      "We can't reach our servers right now. Try again in a moment.",
    );
    expect(screen.queryByText('Posting in groups needs Premium.')).toBeNull();
    expect(screen.queryByTestId('group.cannotPost')).toBeNull();
    await fireEvent.press(screen.getByTestId('group.entitlementsRetry'));
    await flush();
    expect(screen.getByTestId('d13-msg')).toBeOnTheScreen();
  });

  it('offline: send is off and says so', async () => {
    await open();
    await act(async () => useNetworkStore.setState({ online: false }));
    await fireEvent.changeText(screen.getByTestId('d13-msg'), 'Hi');
    expect(screen.getByTestId('group.offline')).toBeOnTheScreen();
    expect(screen.getByTestId('group.send')).toBeDisabled();
  });

  it('who may post: the reason shows in place of the composer', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(plan({}));
    await open();
    expect(screen.queryByTestId('d13-msg')).toBeNull();
    expect(screen.getByTestId('group.cannotPost')).toHaveTextContent(
      'Posting in groups needs Premium.',
    );
    await screen.unmount();
    jest.mocked(profileCalls.entitlements).mockResolvedValue(plan({ 'groups.post': true }));
    calls.detail.mockResolvedValue(detail({ post_rule: 'admins' }));
    await open();
    expect(screen.getByTestId('group.cannotPost')).toHaveTextContent(
      'Only the owner and admins post in this group.',
    );
    await screen.unmount();
    calls.detail.mockResolvedValue(detail({ status: 'paused' }));
    await open();
    expect(screen.getByTestId('group.cannotPost')).toHaveTextContent(/is paused/);
    await screen.unmount();
    // P-1307 (TRX-1081), as the API since P-1304: an admin of an admins-only group posts with
    // groups.post; a lapsed one (no groups.post) gets the upsell, not a composer the API refuses.
    calls.detail.mockResolvedValue(
      detail({ post_rule: 'admins', my: membership({ role: 'admin' }) }),
    );
    jest.mocked(profileCalls.entitlements).mockResolvedValue(plan({ 'groups.post': true }));
    await open();
    expect(screen.getByTestId('d13-msg')).toBeOnTheScreen();
    await screen.unmount();
    for (const role of ['owner', 'admin'] as const) {
      calls.detail.mockResolvedValue(detail({ post_rule: 'admins', my: membership({ role }) }));
      jest.mocked(profileCalls.entitlements).mockResolvedValue(plan({}));
      await open();
      expect(screen.queryByTestId('d13-msg')).toBeNull();
      expect(screen.getByTestId('group.cannotPost')).toHaveTextContent(
        'Posting in groups needs Premium.',
      );
      await screen.unmount();
    }
  });

  it('P-1307: an admin refused for the plan on send (403 entitlement) gets the upsell in place of the composer', async () => {
    // The plan lapsed after the screen read it: the send is refused, the plan is read again.
    calls.detail.mockResolvedValue(
      detail({ post_rule: 'admins', my: membership({ role: 'admin' }) }),
    );
    jest
      .mocked(profileCalls.entitlements)
      .mockResolvedValueOnce(plan({ 'groups.post': true }))
      .mockResolvedValue(plan({}));
    calls.send.mockRejectedValue(problem('entitlement', 403));
    await open();
    await sendText('Hi all');
    await waitFor(() => expect(screen.queryByTestId('d13-msg')).toBeNull());
    expect(screen.getByTestId('group.cannotPost')).toHaveTextContent(
      'Posting in groups needs Premium.',
    );
  });
});

describe('D13 message actions', () => {
  it('reactions are hidden while groups.reaction_set is unset', async () => {
    await open();
    await actionsOn(3);
    expect(screen.getByTestId('group.actionsMenu')).toBeOnTheScreen();
    expect(screen.queryByTestId('group.react.👍')).toBeNull();
  });

  it('reacts from the set; the same emoji again removes it', async () => {
    setConfig({ 'groups.reaction_set': ['👍', '🎉'] });
    calls.react.mockResolvedValue({
      message_id: gmsg(3, OTHER).id,
      reactions: [{ emoji: '👍', count: 1, mine: true }],
    });
    await open();
    await actionsOn(3);
    await fireEvent.press(screen.getByTestId('group.react.👍'));
    await flush();
    expect(calls.react).toHaveBeenCalledWith(GID, gmsg(3, OTHER).id, '👍');
    expect(screen.getByTestId(`group.reactions.${gmsg(3, OTHER).id}`)).toHaveTextContent('👍');
    await actionsOn(3);
    await fireEvent.press(screen.getByTestId('group.react.👍'));
    await flush();
    expect(calls.unreact).toHaveBeenCalledWith(GID, gmsg(3, OTHER).id);
    expect(screen.queryByTestId(`group.reactions.${gmsg(3, OTHER).id}`)).toBeNull();
  });

  it('a refused reaction says why', async () => {
    setConfig({ 'groups.reaction_set': ['👍'] });
    calls.react.mockRejectedValue(problem('group_paused', 409));
    await open();
    await actionsOn(3);
    await fireEvent.press(screen.getByTestId('group.react.👍'));
    await flush();
    expect(screen.getByTestId('group.actionFailed')).toBeOnTheScreen();
  });

  it("copies the text; reports someone else's message as a group message from chat actions", async () => {
    await open();
    await actionsOn(3);
    await fireEvent.press(screen.getByTestId('group.copy'));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('Message 3');
    await actionsOn(3);
    expect(screen.queryByTestId('group.delete')).toBeNull();
    await fireEvent.press(screen.getByTestId('group.report'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/report/[userId]',
      params: {
        userId: OTHER,
        context: 'chat_actions',
        subjectType: 'group_message',
        subjectId: gmsg(3, OTHER).id,
      },
    });
  });

  // Store S18 (P-1194): block a sender from inside the room, through H4 with surface `group`.
  it("blocks someone else's sender through H4 from the group; never one's own", async () => {
    await open();
    await actionsOn(3);
    expect(screen.getByTestId('group.block')).toHaveTextContent('Block Amaka');
    await fireEvent.press(screen.getByTestId('group.block'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/block/[userId]',
      params: { userId: OTHER, surface: 'group' },
    });
    expect(screen.queryByTestId('group.actionsMenu')).toBeNull();
    await fireEvent(screen.getByTestId(`group.msg.${gmsg(2, ME).id}`), 'longPress');
    expect(screen.queryByTestId('group.block')).toBeNull();
  });

  it('deletes the own message after confirming; the owner or an admin may delete any', async () => {
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _body, buttons) => {
      buttons?.find((button) => button.style === 'destructive')?.onPress?.();
    });
    calls.remove.mockResolvedValue();
    await open();
    await fireEvent(screen.getByTestId(`group.msg.${gmsg(2, ME).id}`), 'longPress');
    expect(screen.queryByTestId('group.report')).toBeNull();
    await fireEvent.press(screen.getByTestId('group.delete'));
    await flush();
    expect(calls.remove).toHaveBeenCalledWith(GID, gmsg(2, ME).id);
    expect(screen.getByTestId(`group.msg.${gmsg(2, ME).id}`)).toHaveTextContent('Message deleted');
    await screen.unmount();
    calls.detail.mockResolvedValue(detail({ my: membership({ role: 'admin' }) }));
    await open();
    await actionsOn(3);
    expect(screen.getByTestId('group.delete')).toBeOnTheScreen();
  });

  it('reply is not offered to someone who cannot post', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(plan({}));
    await open();
    await actionsOn(3);
    expect(screen.queryByTestId('group.reply')).toBeNull();
  });
});

describe('D13 kept current', () => {
  it("this group's new, deleted and reaction events change the room; another group's do not", async () => {
    await open();
    await emit('group.message.new', { message: gmsg(4, OTHER, { body: 'New here' }) });
    expect(screen.getByTestId(`group.msg.${gmsg(4, OTHER).id}`)).toHaveTextContent('New here');
    await emit('group.message.new', {
      message: gmsg(5, OTHER, { group_id: '0190f0f0-0000-7000-8000-00000000a999' }),
    });
    expect(screen.queryByTestId(`group.msg.${gmsg(5, OTHER).id}`)).toBeNull();
    await emit('group.message.reaction', {
      group_id: GID,
      message_id: gmsg(3, OTHER).id,
      reactions: [{ emoji: '🎉', count: 3 }],
    });
    expect(screen.getByTestId(`group.reactions.${gmsg(3, OTHER).id}`)).toHaveTextContent('🎉 3');
    await emit('group.message.deleted', {
      group_id: GID,
      message_id: gmsg(3, OTHER).id,
      deleted_at: '2026-12-23T11:59:00.000Z',
    });
    expect(screen.getByTestId(`group.msg.${gmsg(3, OTHER).id}`)).toHaveTextContent(
      'Message deleted',
    );
  });

  it('group.updated for this group reads it again', async () => {
    await open();
    expect(calls.detail).toHaveBeenCalledTimes(1);
    await emit('group.updated', { group_id: GID, status: 'paused', membership: membership() });
    expect(calls.detail).toHaveBeenCalledTimes(2);
    await emit('group.updated', {
      group_id: '0190f0f0-0000-7000-8000-00000000a999',
      status: 'active',
      membership: null,
    });
    expect(calls.detail).toHaveBeenCalledTimes(2);
  });

  it('earlier messages load on request', async () => {
    calls.messages.mockImplementation(async (_group, cursor) =>
      cursor
        ? messagesPage([gmsg(1, OTHER, { body: 'Oldest' })])
        : messagesPage([gmsg(3, OTHER)], { next_cursor: 'c2', has_more: true }),
    );
    await open();
    await fireEvent.press(screen.getByTestId('group.earlier'));
    await flush();
    expect(calls.messages).toHaveBeenLastCalledWith(GID, 'c2');
    expect(screen.getByTestId(`group.msg.${gmsg(1, OTHER).id}`)).toHaveTextContent('Oldest');
  });
});

describe('D13 for someone not in the group', () => {
  it('shows the group and Join, never its messages; joining opens the room', async () => {
    calls.detail.mockResolvedValue(detail({ my: null }));
    calls.join.mockResolvedValue(membership());
    await open();
    expect(screen.getByTestId('group.outside')).toHaveTextContent(/Books, monthly\./);
    expect(screen.getByTestId('group.rules')).toHaveTextContent(/1\. Be kind\./);
    expect(calls.messages).not.toHaveBeenCalled();
    expect(calls.pinned).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('group.join'));
    await flush();
    expect(calls.join).toHaveBeenCalledWith(GID);
    expect(calls.messages).toHaveBeenCalled();
    expect(screen.getByTestId(`group.msg.${gmsg(3, OTHER).id}`)).toBeOnTheScreen();
  });

  it('an ask group: Request to join, then "Request sent"', async () => {
    calls.detail.mockResolvedValue(detail({ my: null, join_rule: 'ask' }));
    calls.join.mockResolvedValue(membership({ status: 'pending_approval' }));
    await open();
    expect(screen.getByTestId('group.join')).toHaveTextContent('Request to join');
    await fireEvent.press(screen.getByTestId('group.join'));
    await flush();
    expect(screen.getByTestId('group.pending')).toHaveTextContent('Request sent');
    expect(calls.messages).not.toHaveBeenCalled();
  });

  it('invite-only says so; without the Black Badge joining says what it needs', async () => {
    calls.detail.mockResolvedValue(detail({ my: null, join_rule: 'invite' }));
    await open();
    expect(screen.queryByTestId('group.join')).toBeNull();
    expect(screen.getByTestId('group.inviteOnly')).toBeOnTheScreen();
    await screen.unmount();
    calls.detail.mockResolvedValue(detail({ my: null }));
    calls.join.mockRejectedValue(problem('entitlement', 403));
    await open();
    await fireEvent.press(screen.getByTestId('group.join'));
    await flush();
    expect(screen.getByTestId('group.joinError')).toHaveTextContent(
      'Joining groups needs the Black Badge.',
    );
  });

  it('a group that is not there (or hidden) says so, with no retry', async () => {
    calls.detail.mockRejectedValue(problem('not_found', 404));
    await open();
    expect(screen.getByTestId('group.error')).toHaveTextContent("This group isn't available.");
    expect(screen.queryByTestId('group.retry')).toBeNull();
  });

  // P-1013 (TRX-789) M6: groups off (404 feature_disabled) reads like not found, with no Retry.
  it('groups turned off says the group is not available, with no retry', async () => {
    calls.detail.mockRejectedValue(problem('feature_disabled', 404));
    await open();
    expect(screen.getByTestId('group.error')).toHaveTextContent("This group isn't available.");
    expect(screen.queryByTestId('group.retry')).toBeNull();
  });

  it('messages refused as not a member read the group again', async () => {
    calls.messages.mockRejectedValue(problem('group_role_required', 403));
    await open();
    expect(calls.detail).toHaveBeenCalledTimes(2);
  });
});

describe('D13 header (P-0869)', () => {
  it('About opens D13A, for members and others alike', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('group.about'));
    expect(mockRouter.push).toHaveBeenCalledWith(`/group/${GID}/about`);
    await screen.unmount();
    calls.detail.mockResolvedValue(detail({ my: null }));
    await open();
    expect(screen.getByTestId('group.about').props.accessibilityLabel).toBe('About Lagos Readers');
  });
});

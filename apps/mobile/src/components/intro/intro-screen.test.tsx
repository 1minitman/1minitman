import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import {
  AccessibilityInfo,
  Keyboard,
  ScrollView,
  TextInput,
  type ScrollViewInstance,
} from 'react-native';
import IntroScreen, { shownLeft } from '@/app/intro/[matchId]/index';
import { armIntro, clearArmedIntros } from '@/lib/use-intro-session';
import { discoveryCalls, type MatchSummary } from '@/lib/discovery';
import { useConfigStore } from '@/lib/config';
import { AppError } from '@/lib/errors';
import { clearServerOffsets, introCalls, noteServerDate } from '@/lib/intros';
import { ME, NOW, OTHER, SID, message, sessionFixture } from '@/lib/intros.test-support';
import { createEventBus } from '@/lib/realtime/event-bus';

// MOD-08-MOB-02 (P-0812): D6, text only, against a stand-in API, socket and router.
const MATCH_ID = '0190f0f0-0000-7000-8000-0000000000a9';
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
const mockFocus: { effect: (() => void) | null } = { effect: null };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ matchId: '0190f0f0-0000-7000-8000-0000000000a9' }),
  useFocusEffect: (effect: () => void) => {
    mockFocus.effect = effect;
  },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
// D6's focus effect here is the refetch; leaving once blocked is tested in its own file (P-1044).
jest.mock('@/lib/use-leave-if-blocked', () => ({ useLeaveIfBlocked: jest.fn() }));
const mockHaptic = jest.fn();
jest.mock('@/lib/haptics', () => ({ useHaptic: jest.fn(() => mockHaptic) }));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: { match: jest.fn() },
}));
jest.mock('@/lib/intros', () => ({
  ...jest.requireActual('@/lib/intros'),
  introCalls: {
    open: jest.fn(),
    sendText: jest.fn(),
    sendVoice: jest.fn(),
    decide: jest.fn(),
    skip: jest.fn(),
  },
}));
jest.mock('@/lib/thread', () => ({
  ...jest.requireActual('@/lib/thread'),
  MEDIA_WAITS_MS: [1, 1],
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
const mockBus = createEventBus();
jest.mock('@/lib/realtime/realtime', () => ({ realtime: () => ({ bus: mockBus }) }));

const match = jest.mocked(discoveryCalls.match);
const calls = jest.mocked(introCalls);
const VIEW = (): MatchSummary => ({
  id: MATCH_ID,
  kind: 'match',
  status: 'active',
  intro_session_id: SID,
  intro_expires_at: '2026-12-23T11:00:00.000Z',
  created_at: '2026-12-22T11:00:00.000Z',
  other: {
    user_id: OTHER,
    nickname: 'Amaka',
    age: 27,
    is_verified: true,
    photo_url: null,
    distance_band: 'Within 5 km',
    shared_specs: [],
    active_now: false,
  },
  intro_status: 'live',
  decide_by: null,
});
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
const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <IntroScreen />
    </QueryClientProvider>,
  );
  await flush();
};

beforeEach(() => {
  // Opened from D5 (the member's tap arms it, P-1045); a link is tested on its own below.
  clearArmedIntros();
  clearServerOffsets();
  armIntro('0190f0f0-0000-7000-8000-0000000000a9');
  jest.clearAllMocks();
  mockBus.clear();
  mockFocus.effect = null;
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
  match.mockResolvedValue(VIEW());
  calls.open.mockResolvedValue(sessionFixture());
});

test('waiting: opening the screen opens the intro; it says who it is waiting for', async () => {
  calls.open.mockResolvedValue(
    sessionFixture({ status: 'waiting', other_opened_at: null, started_at: null, ends_at: null }),
  );
  await open();
  expect(calls.open).toHaveBeenCalledWith(SID);
  expect(screen.getByTestId('screen.D6')).toBeOnTheScreen();
  expect(screen.getByTestId('intro.waiting')).toHaveTextContent(/Waiting for Amaka to join/);
  expect(screen.queryByTestId('d6-msg')).toBeNull();
});

test('P-1312: with the keyboard up, the message field and Send are scrolled into view', async () => {
  const on: Record<string, (() => void)[]> = { keyboardDidShow: [], keyboardDidHide: [] };
  jest.spyOn(Keyboard, 'addListener').mockImplementation((event, handler) => {
    on[event]?.push(handler as () => void);
    return { remove: jest.fn() } as unknown as ReturnType<typeof Keyboard.addListener>;
  });
  // P-1326 (TRX-1100): the shared KeyboardScrollView asks React Native which field is focused.
  let focused: object | null = null;
  jest
    .spyOn(TextInput.State, 'currentlyFocusedInput')
    .mockImplementation(() => focused as ReturnType<typeof TextInput.State.currentlyFocusedInput>);
  jest
    .spyOn(ScrollView.prototype, 'getInnerViewRef')
    .mockImplementation(() => ({}) as ReturnType<ScrollViewInstance['getInnerViewRef']>);
  const field = {
    measureLayout: (_to: unknown, ok: (...n: number[]) => void) => ok(0, 300, 340, 96),
  };
  const toEnd = jest.spyOn(ScrollView.prototype, 'scrollToEnd').mockImplementation(() => {});
  const emit = (event: string) => act(() => on[event]?.forEach((h) => h()));
  const frame = () =>
    act(() =>
      fireEvent(screen.getByTestId('intro.scroll'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 400 } },
      }),
    );
  await open();
  // The keyboard without the message field focused: not scrolled.
  await emit('keyboardDidShow');
  await frame();
  expect(toEnd).not.toHaveBeenCalled();
  await emit('keyboardDidHide');
  // iOS: the keyboard comes up for the field and the frame is already its new size.
  focused = field;
  await emit('keyboardDidShow');
  expect(toEnd).toHaveBeenCalledWith({ animated: true });
  // Android: the frame shrinks after the keyboard's event; the scroll follows it.
  toEnd.mockClear();
  await frame();
  expect(toEnd).toHaveBeenCalledWith({ animated: true });
  // Keyboard down, or the field left: the frame changing does not scroll.
  toEnd.mockClear();
  await emit('keyboardDidHide');
  await frame();
  await emit('keyboardDidShow');
  focused = null;
  await frame();
  expect(toEnd).toHaveBeenCalledTimes(1);
  jest.restoreAllMocks();
});

test('live: the ring and the time left as text; one message, then it shows as sent', async () => {
  calls.sendText.mockResolvedValue(message(ME, 'Hi Amaka'));
  await open();
  // The ring is decoration, hidden from screen readers; the time left is the text.
  expect(screen.getByTestId('intro.ring', { includeHiddenElements: true })).toBeOnTheScreen();
  expect(screen.getByTestId('intro.clock')).toHaveTextContent('0:30 left');
  expect(screen.getByTestId('intro.theirMessage')).toHaveTextContent(
    "Amaka hasn't sent a message yet.",
  );
  await fireEvent.changeText(screen.getByTestId('d6-msg'), '  Hi Amaka ');
  expect(screen.getByText('8 of 280 characters')).toBeOnTheScreen();
  await fireEvent.press(screen.getByTestId('intro.send'));
  await flush();
  expect(calls.sendText).toHaveBeenCalledWith(SID, 'Hi Amaka', expect.any(String));
  expect(screen.getByTestId('intro.myMessage')).toHaveTextContent('Hi Amaka');
  expect(screen.queryByTestId('d6-msg')).toBeNull();
});

test('their message shows; over the cap the field says so and Send is off', async () => {
  calls.open.mockResolvedValue(sessionFixture({ messages: [message(OTHER, 'Hello you')] }));
  await open();
  expect(screen.getByTestId('intro.theirMessage')).toHaveTextContent('Hello you');
  await fireEvent.changeText(screen.getByTestId('d6-msg'), 'x'.repeat(281));
  expect(screen.getByTestId('d6-msg.error')).toHaveTextContent(/at most 280 characters/);
  expect(screen.getByTestId('intro.send')).toBeDisabled();
});

test('a refused send says why and keeps the text', async () => {
  calls.sendText.mockRejectedValue(problem('safety_filter', 422));
  await open();
  await fireEvent.changeText(screen.getByTestId('d6-msg'), 'Hi');
  await fireEvent.press(screen.getByTestId('intro.send'));
  await flush();
  expect(screen.getByTestId('d6-msg.error')).toBeOnTheScreen();
  expect(screen.getByTestId('d6-msg').props.value).toBe('Hi');
});

test('a 422 on the message says what is wrong with it, not the generic wording (P-1012)', async () => {
  calls.sendText.mockRejectedValue(
    new AppError({
      ...problem('validation', 422),
      fields: [{ path: 'body', code: 'contact_details', message: 'x' }] as AppError['fields'],
    }),
  );
  await open();
  await fireEvent.changeText(screen.getByTestId('d6-msg'), 'Call 0800');
  await fireEvent.press(screen.getByTestId('intro.send'));
  await flush();
  expect(screen.getByTestId('d6-msg.error')).toHaveTextContent(/contact details/i);
});

test('409 conversation_not_live (P-1028, TRX-804, M16): the session is read again and the composer goes', async () => {
  calls.sendText.mockRejectedValue(problem('conversation_not_live', 409));
  await open();
  await fireEvent.changeText(screen.getByTestId('d6-msg'), 'Hi');
  calls.open.mockResolvedValue(sessionFixture({ status: 'expired' }));
  const reads = calls.open.mock.calls.length;
  const matchReads = match.mock.calls.length;
  await fireEvent.press(screen.getByTestId('intro.send'));
  await flush();
  expect(calls.open.mock.calls.length).toBeGreaterThan(reads);
  expect(match.mock.calls.length).toBeGreaterThan(matchReads);
  expect(screen.queryByTestId('d6-msg')).toBeNull();
  expect(screen.queryByTestId('intro.send')).toBeNull();
  expect(screen.getByTestId('intro.state.expired')).toBeOnTheScreen();
});

test('a 429 holds Send until its wait is over (P-1012)', async () => {
  calls.sendText.mockRejectedValueOnce(
    new AppError({ ...problem('rate_limited', 429), retryAfterSeconds: 3 }),
  );
  await open();
  await fireEvent.changeText(screen.getByTestId('d6-msg'), 'Hi');
  await fireEvent.press(screen.getByTestId('intro.send'));
  await flush();
  expect(screen.getByTestId('d6-msg.error')).toHaveTextContent(/3/);
  expect(screen.getByTestId('intro.send')).toBeDisabled();
  // Date.now is pinned in this file: the wait's end is reached by moving it, then one tick.
  jest.spyOn(Date, 'now').mockReturnValue(NOW + 3_000);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 1_100)));
  expect(screen.getByTestId('intro.send')).toBeEnabled();
});

test('10 s left: the double-soft haptic plays once', async () => {
  const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
  calls.open.mockResolvedValue(sessionFixture({ ends_at: new Date(NOW + 8_000).toISOString() }));
  await open();
  expect(screen.getByTestId('intro.clock')).toHaveTextContent('0:08 left');
  expect(mockHaptic).toHaveBeenCalledTimes(1);
  // P-1076 (1MM-STD-03 section 7.4 rule 5): the turning point is said, once.
  expect(announce).toHaveBeenCalledWith('0:08 left');
  announce.mockClear();
  // The next tick: still under 10 s, no second haptic.
  jest.spyOn(Date, 'now').mockReturnValue(NOW + 1_000);
  await act(() => new Promise((r) => setTimeout(r, 1_100)));
  expect(screen.getByTestId('intro.clock')).toHaveTextContent('0:07 left');
  expect(mockHaptic).toHaveBeenCalledTimes(1);
  expect(announce).not.toHaveBeenCalled();
});

const DECIDE = '/intro/0190f0f0-0000-7000-8000-0000000000a9/decide';

test('P-1232: at 0 MF3 opens at once, while the session still reads live; once only', async () => {
  calls.open.mockResolvedValue(sessionFixture({ ends_at: new Date(NOW).toISOString() }));
  await open();
  expect(mockRouter.replace).toHaveBeenCalledWith(DECIDE);
  // The read again at 0 says ended (the worker caught up): no second hand-over.
  calls.open.mockResolvedValue(sessionFixture({ status: 'ended' }));
  await act(() => mockBus.emit('intro.ended', { intro_session_id: SID }));
  await flush();
  expect(mockRouter.replace).toHaveBeenCalledTimes(1);
});

test('P-1232: the countdown runs on the server clock from the Date offset', async () => {
  // The device says 3 s left; the server's clock is 5 s ahead, so its minute is over.
  calls.open.mockResolvedValue(sessionFixture({ ends_at: new Date(NOW + 3_000).toISOString() }));
  noteServerDate(SID, new Date(NOW + 5_000).toUTCString(), NOW);
  await open();
  expect(mockRouter.replace).toHaveBeenCalledWith(DECIDE);
});

test('P-1232: a server clock behind the device holds MF3 until its own 0', async () => {
  // The device's minute is over, but the server is 4 s behind: 4 s left there.
  calls.open.mockResolvedValue(sessionFixture({ ends_at: new Date(NOW).toISOString() }));
  noteServerDate(SID, new Date(NOW - 4_000).toUTCString(), NOW);
  await open();
  expect(screen.getByTestId('intro.clock')).toHaveTextContent('0:04 left');
  expect(mockRouter.replace).not.toHaveBeenCalled();
});

test('untimed: no ring', async () => {
  calls.open.mockResolvedValue(sessionFixture({ untimed: true, ends_at: null }));
  await open();
  expect(screen.getByTestId('intro.untimed')).toBeOnTheScreen();
  expect(screen.queryByTestId('intro.ring', { includeHiddenElements: true })).toBeNull();
});

test('the session’s own events, focus and resume read it again; other sessions do not', async () => {
  await open();
  expect(calls.open).toHaveBeenCalledTimes(1);
  await act(() => mockBus.emit('intro.started', { intro_session_id: 'another' }));
  await flush();
  expect(calls.open).toHaveBeenCalledTimes(1);
  await act(() => mockBus.emit('intro.opened', { intro_session_id: SID }));
  await flush();
  expect(calls.open).toHaveBeenCalledTimes(2);
  // The first focus is the screen opening; coming back reads it again.
  await act(() => mockFocus.effect?.());
  await act(() => mockFocus.effect?.());
  await flush();
  expect(calls.open).toHaveBeenCalledTimes(3);
});

test('P-1234: their message arriving (intro.message, ids only) shows it while the minute runs', async () => {
  await open();
  expect(screen.getByTestId('intro.theirMessage')).toHaveTextContent(
    "Amaka hasn't sent a message yet.",
  );
  calls.open.mockResolvedValue(sessionFixture({ messages: [message(OTHER, 'Hello you')] }));
  await act(() => mockBus.emit('intro.message', { intro_session_id: 'another' }));
  await flush();
  expect(calls.open).toHaveBeenCalledTimes(1);
  await act(() => mockBus.emit('intro.message', { intro_session_id: SID }));
  await flush();
  expect(calls.open).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('intro.theirMessage')).toHaveTextContent('Hello you');
});

test('ended: MF3 takes over', async () => {
  calls.open.mockResolvedValue(sessionFixture({ status: 'ended' }));
  await open();
  expect(mockRouter.replace).toHaveBeenCalledWith(`/intro/${MATCH_ID}/decide`);
  // P-1232: the hand-over happens once.
  expect(mockRouter.replace).toHaveBeenCalledTimes(1);
});

test.each([
  ['entitlement', 403, /come with the Black Badge/, 'intro.toChats'],
  ['expired', 410, /expired/, 'intro.toChats'],
  ['already_decided', 409, /already made your choice/, 'intro.toChats'],
  ['restricted', 403, /./, 'intro.retry'],
])('a %s answer says so', async (reason, status, text, action) => {
  calls.open.mockRejectedValue(problem(reason, status));
  await open();
  expect(screen.getByTestId('intro.error')).toHaveTextContent(text);
  expect(screen.getByTestId(action)).toBeOnTheScreen();
});

test('"Not this time" only leaves', async () => {
  await open();
  await fireEvent.press(screen.getByTestId('intro.notThisTime'));
  expect(mockRouter.back).toHaveBeenCalled();
  expect(calls.decide).not.toHaveBeenCalled();
  expect(calls.open).toHaveBeenCalledTimes(1);
});

test('a match without a session has no intro to open', async () => {
  match.mockResolvedValue({ ...VIEW(), intro_session_id: null });
  await open();
  expect(screen.getByTestId('intro.unavailable')).toBeOnTheScreen();
  expect(calls.open).not.toHaveBeenCalled();
});

describe('MF2 voice notes (P-0863)', () => {
  const voice = (sender: string, url: string | null, durationMs: number) => ({
    ...message(sender, ''),
    kind: 'voice' as const,
    body: null,
    media_id: '0190f0f0-0000-7000-8000-0000000bb0f1',
    duration_ms: durationMs,
    url,
    url_expires_at: url ? '2026-12-22T12:05:00.000Z' : null,
  });

  it('their voice note plays, with its length', async () => {
    calls.open.mockResolvedValue(
      sessionFixture({ messages: [voice(OTHER, 'https://m.example.test/t.m4a', 9_000)] }),
    );
    await open();
    expect(screen.getByTestId('intro.theirVoice')).toHaveTextContent(/Voice note, 0:09/);
    expect(screen.getByTestId('intro.theirVoice.play').props.accessibilityLabel).toBe(
      "Play Amaka's voice note",
    );
  });

  it('the recorder is for voice_intro, capped by intro.voice_max_seconds (20 s unless set)', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('intro.voice.open'));
    expect(screen.getByTestId('intro.voice.stubProps')).toHaveTextContent('voice_intro:20000');
    await screen.unmount();
    useConfigStore.setState({ config: { config: { 'intro.voice_max_seconds': 15 } } as never });
    await open();
    await fireEvent.press(screen.getByTestId('intro.voice.open'));
    expect(screen.getByTestId('intro.voice.stubProps')).toHaveTextContent('voice_intro:15000');
    useConfigStore.setState({ config: null });
  });

  it('a recorded note is sent instead of text, and then shows as mine', async () => {
    calls.sendVoice.mockResolvedValue(voice(ME, 'https://m.example.test/m.m4a', 6_000));
    await open();
    await fireEvent.press(screen.getByTestId('intro.voice.open'));
    expect(screen.queryByTestId('d6-msg')).toBeNull();
    await fireEvent.press(screen.getByTestId('intro.voice.stubSend'));
    await flush();
    expect(calls.sendVoice).toHaveBeenCalledWith(SID, 'v1', expect.any(String));
    expect(screen.getByTestId('intro.myVoice')).toHaveTextContent(/Voice note, 0:06/);
  });

  it('a 422 on the note is final: sent once, not tried again (P-0865)', async () => {
    calls.sendVoice.mockRejectedValue(
      new AppError({
        reason: 'validation',
        status: 422,
        requestId: 'req-1',
        retry: 'never',
        fields: [{ path: 'media_id', code: 'invalid_format', message: 'x' }],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await open();
    await fireEvent.press(screen.getByTestId('intro.voice.open'));
    await fireEvent.press(screen.getByTestId('intro.voice.stubSend'));
    for (let i = 0; i < 5; i += 1) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(calls.sendVoice).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/still being checked/)).toBeNull();
  });

  it('a note still processing is sent again, then says so; Type instead goes back', async () => {
    calls.sendVoice.mockRejectedValue(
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
    await fireEvent.press(screen.getByTestId('intro.voice.open'));
    await fireEvent.press(screen.getByTestId('intro.voice.stubSend'));
    for (let i = 0; i < 5; i += 1) await act(() => new Promise((r) => setTimeout(r, 5)));
    expect(calls.sendVoice).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('intro.voice.status')).toHaveTextContent(/still being checked/);
    await fireEvent.press(screen.getByTestId('intro.voice.stubCancel'));
    expect(screen.getByTestId('d6-msg')).toBeOnTheScreen();
  });

  it('leaving the screen while a note waits stops it being sent again', async () => {
    calls.sendVoice.mockRejectedValue(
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
    // Waits long enough that the screen is surely left mid-ladder (the module's array is read live).
    const waits = jest.requireMock<{ MEDIA_WAITS_MS: number[] }>('@/lib/thread').MEDIA_WAITS_MS;
    waits.splice(0, waits.length, 60, 60);
    await open();
    await fireEvent.press(screen.getByTestId('intro.voice.open'));
    await fireEvent.press(screen.getByTestId('intro.voice.stubSend'));
    await screen.unmount();
    const sent = calls.sendVoice.mock.calls.length;
    for (let i = 0; i < 5; i += 1) await act(() => new Promise((r) => setTimeout(r, 5)));
    // The ladder would make 3 tries in all; after leaving, none is added.
    expect(sent).toBeLessThan(3);
    await act(() => new Promise((r) => setTimeout(r, 200)));
    expect(calls.sendVoice).toHaveBeenCalledTimes(sent);
    waits.splice(0, waits.length, 1, 1);
  });

  it('a refusal for what the note says is shown, not retried', async () => {
    calls.sendVoice.mockRejectedValue(problem('safety_filter', 422));
    await open();
    await fireEvent.press(screen.getByTestId('intro.voice.open'));
    await fireEvent.press(screen.getByTestId('intro.voice.stubSend'));
    await flush();
    expect(calls.sendVoice).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('intro.voice.error')).toBeOnTheScreen();
  });
});

test('from a link: nothing opens the intro until the member taps Start (P-1045)', async () => {
  clearArmedIntros();
  await open();
  expect(screen.getByTestId('intro.start.body')).toHaveTextContent(/starts once you're both here/);
  expect(calls.open).not.toHaveBeenCalled();
  // Focus (the first one is the opening's own, so twice) does not open it either.
  await act(() => mockFocus.effect?.());
  await act(() => mockFocus.effect?.());
  expect(calls.open).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByTestId('intro.start'));
  await flush();
  expect(calls.open).toHaveBeenCalledTimes(1);
});

test('with reduced motion the number steps every 10 s, never below the time left (P-1077)', () => {
  expect(shownLeft(43, true)).toBe(50);
  expect(shownLeft(40, true)).toBe(40);
  expect(shownLeft(1, true)).toBe(10);
  expect(shownLeft(0, true)).toBe(0);
  expect(shownLeft(43, false)).toBe(43);
});

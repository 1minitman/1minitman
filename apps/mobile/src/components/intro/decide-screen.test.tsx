import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import DecideScreen from '@/app/intro/[matchId]/decide';
import { armIntro, clearArmedIntros } from '@/lib/use-intro-session';
import { CONVERSATIONS_KEY, FRESH_MATCHES_KEY } from '@/lib/chats';
import { discoveryCalls, type MatchSummary } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { NOT_ENDED_WAIT_MS, introCalls } from '@/lib/intros';
import { ME, NOW, OTHER, SID, message, sessionFixture } from '@/lib/intros.test-support';
import { createEventBus } from '@/lib/realtime/event-bus';

// MOD-08-MOB-02 (P-0812): MF3 against a stand-in API, socket and router.
const MATCH_ID = '0190f0f0-0000-7000-8000-0000000000a9';
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ matchId: '0190f0f0-0000-7000-8000-0000000000a9' }),
  useFocusEffect: jest.fn(),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: { match: jest.fn() },
}));
jest.mock('@/lib/intros', () => ({
  ...jest.requireActual('@/lib/intros'),
  introCalls: { open: jest.fn(), sendText: jest.fn(), decide: jest.fn(), skip: jest.fn() },
}));
// P-1232: MF3 shows a voice message with the voice player.
jest.mock('expo-audio', () => ({
  useAudioPlayer: () => ({ play: jest.fn(), pause: jest.fn(), seekTo: jest.fn(async () => {}) }),
  useAudioPlayerStatus: () => ({ playing: false }),
}));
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
  intro_status: 'ended',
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
let client: QueryClient;
const open = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  jest.spyOn(client, 'invalidateQueries');
  await render(
    <QueryClientProvider client={client}>
      <DecideScreen />
    </QueryClientProvider>,
  );
  await flush();
};
const ended = () =>
  sessionFixture({
    status: 'ended',
    decide_by: new Date(NOW + (2 * 60 + 5) * 60_000).toISOString(),
  });
const invalidated = () =>
  jest.mocked(client.invalidateQueries).mock.calls.map(([filters]) => filters?.queryKey);

beforeEach(() => {
  // Opened from D5 (the member's tap arms it, P-1045); a link is tested on its own below.
  clearArmedIntros();
  armIntro('0190f0f0-0000-7000-8000-0000000000a9');
  jest.clearAllMocks();
  mockBus.clear();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  match.mockResolvedValue(VIEW());
  calls.open.mockResolvedValue(ended());
});

test('the prompt, the time left to choose, and two real buttons', async () => {
  await open();
  expect(screen.getByTestId('screen.MF3')).toBeOnTheScreen();
  expect(screen.getByTestId('decide.prompt')).toHaveTextContent(/keep talking with Amaka/);
  expect(screen.getByTestId('decide.left')).toHaveTextContent('2 h 5 min left to choose');
  expect(screen.getByTestId('decide.keep')).toBeEnabled();
  expect(screen.getByTestId('decide.moveOn')).toBeEnabled();
  expect(invalidated()).toEqual([]);
});

test('Keep while the other has not chosen: waiting, then their choice arrives as an event', async () => {
  calls.decide.mockResolvedValue({ outcome: 'waiting' });
  await open();
  await fireEvent.press(screen.getByTestId('decide.keep'));
  await flush();
  expect(calls.decide).toHaveBeenCalledWith(SID, 'keep', expect.any(String));
  expect(screen.getByTestId('decide.outcome.waiting')).toHaveTextContent(
    'Waiting for Amaka to choose.',
  );
  expect(screen.getByTestId('decide.outcome.waiting').props.accessibilityLiveRegion).toBe('polite');
  expect(screen.queryByTestId('decide.toChats')).toBeNull();
  expect(invalidated()).toEqual([]);
  await act(() =>
    mockBus.emit('intro.decided', { intro_session_id: 'another', outcome: 'moved_on' }),
  );
  expect(screen.getByTestId('decide.outcome.waiting')).toBeOnTheScreen();
  await act(() => mockBus.emit('intro.decided', { intro_session_id: SID, outcome: 'both_keep' }));
  await flush();
  expect(screen.getByTestId('decide.outcome.both_keep')).toHaveTextContent(
    /Your chat with Amaka is open/,
  );
  expect(invalidated()).toEqual(expect.arrayContaining([FRESH_MATCHES_KEY, CONVERSATIONS_KEY]));
  await fireEvent.press(screen.getByTestId('decide.toChats'));
  expect(mockRouter.replace).toHaveBeenCalledWith('/(tabs)/chats');
});

test('both keep, with the fair-use notice', async () => {
  calls.decide.mockResolvedValue({
    outcome: 'both_keep',
    conversation_id: '0190f0f0-0000-7000-8000-00000000c001',
    notice: { key: 'chat.fair_use' },
  });
  await open();
  await fireEvent.press(screen.getByTestId('decide.keep'));
  await flush();
  expect(screen.getByTestId('decide.outcome.both_keep')).toBeOnTheScreen();
  expect(screen.getByTestId('decide.fairUse')).toHaveTextContent(/opened a lot of new chats/);
  // The chat opens (D9, P-0813).
  expect(screen.queryByTestId('decide.toChats')).toBeNull();
  await fireEvent.press(screen.getByTestId('decide.toChat'));
  expect(mockRouter.replace).toHaveBeenCalledWith('/chat/0190f0f0-0000-7000-8000-00000000c001');
});

test('both keep from the other member’s event opens the chat it names', async () => {
  calls.decide.mockResolvedValue({ outcome: 'waiting' });
  await open();
  await fireEvent.press(screen.getByTestId('decide.keep'));
  await flush();
  await act(() =>
    mockBus.emit('intro.decided', {
      intro_session_id: SID,
      outcome: 'both_keep',
      conversation_id: '0190f0f0-0000-7000-8000-00000000c002',
    }),
  );
  await flush();
  await fireEvent.press(screen.getByTestId('decide.toChat'));
  expect(mockRouter.replace).toHaveBeenCalledWith('/chat/0190f0f0-0000-7000-8000-00000000c002');
});

test('Move on: a neutral line, no notice', async () => {
  calls.decide.mockResolvedValue({ outcome: 'moved_on' });
  await open();
  await fireEvent.press(screen.getByTestId('decide.moveOn'));
  await flush();
  expect(calls.decide).toHaveBeenCalledWith(SID, 'move_on', expect.any(String));
  expect(screen.getByTestId('decide.outcome.moved_on')).toHaveTextContent(
    "This one didn't click. That's OK.",
  );
  expect(screen.queryByTestId('decide.fairUse')).toBeNull();
});

test('a Black Badge Keep that needs Premium: the intro is saved', async () => {
  calls.decide.mockRejectedValue(problem('entitlement', 403));
  await open();
  await fireEvent.press(screen.getByTestId('decide.keep'));
  await flush();
  expect(screen.getByTestId('decide.outcome.saved')).toHaveTextContent(
    /Upgrade to Premium to keep talking with Amaka/,
  );
});

test('any other refusal says why and keeps both buttons', async () => {
  calls.decide.mockRejectedValue(problem('internal', 500));
  await open();
  await fireEvent.press(screen.getByTestId('decide.moveOn'));
  await flush();
  expect(screen.getByTestId('decide.failed')).toBeOnTheScreen();
  expect(screen.getByTestId('decide.keep')).toBeEnabled();
});

test('P-1232: what both said, from the session (no socket event carries a message)', async () => {
  calls.open.mockResolvedValue({
    ...ended(),
    messages: [message(ME, 'Hi Amaka'), message(OTHER, 'Hello you')],
  });
  await open();
  expect(screen.getByTestId('decide.theirMessage')).toHaveTextContent('Hello you');
  expect(screen.getByTestId('decide.myMessage')).toHaveTextContent('Hi Amaka');
});

test('P-1232: nothing from the other member says so; no line for a message never sent', async () => {
  await open();
  expect(screen.getByTestId('decide.theirMessage')).toHaveTextContent(
    "Amaka hasn't sent a message yet.",
  );
  expect(screen.queryByTestId('decide.myMessage')).toBeNull();
});

describe('P-1232: opened by D6 at 0, before the worker ends the session', () => {
  const pastEnd = () => sessionFixture({ ends_at: new Date(NOW).toISOString() });
  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('a live session past its end shows the two buttons', async () => {
    calls.open.mockResolvedValue(pastEnd());
    await open();
    jest.useFakeTimers();
    expect(screen.getByTestId('decide.keep')).toBeEnabled();
    expect(screen.getByTestId('decide.moveOn')).toBeEnabled();
    // decide_by is set when the session ends: no time left to choose until then.
    expect(screen.queryByTestId('decide.left')).toBeNull();
  });

  it('a Keep a moment early (409 intro_not_ended) is sent again with its key, and lands', async () => {
    calls.open.mockResolvedValue(pastEnd());
    calls.decide
      .mockRejectedValueOnce(problem('intro_not_ended', 409))
      .mockResolvedValueOnce({ outcome: 'waiting' });
    await open();
    jest.useFakeTimers();
    await fireEvent.press(screen.getByTestId('decide.keep'));
    await act(() => jest.advanceTimersByTimeAsync(NOT_ENDED_WAIT_MS - 1));
    expect(calls.decide).toHaveBeenCalledTimes(1);
    await act(() => jest.advanceTimersByTimeAsync(1));
    expect(calls.decide).toHaveBeenCalledTimes(2);
    expect(calls.decide.mock.calls[1]![2]).toBe(calls.decide.mock.calls[0]![2]);
    expect(screen.getByTestId('decide.outcome.waiting')).toBeOnTheScreen();
  });

  it('still not ended after two more tries: the error, and both buttons stay', async () => {
    calls.open.mockResolvedValue(pastEnd());
    calls.decide.mockRejectedValue(problem('intro_not_ended', 409));
    await open();
    jest.useFakeTimers();
    await fireEvent.press(screen.getByTestId('decide.keep'));
    await act(() => jest.advanceTimersByTimeAsync(2 * NOT_ENDED_WAIT_MS));
    expect(calls.decide).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('decide.failed')).toBeOnTheScreen();
    expect(screen.getByTestId('decide.keep')).toBeEnabled();
  });
});

test('a session already decided or expired shows its outcome', async () => {
  calls.open.mockResolvedValue(sessionFixture({ status: 'decided', outcome: 'moved_on' }));
  await open();
  expect(screen.getByTestId('decide.outcome.moved_on')).toBeOnTheScreen();
  expect(screen.queryByTestId('decide.keep')).toBeNull();
  await screen.unmount();
  calls.open.mockResolvedValue(sessionFixture({ status: 'expired' }));
  await open();
  expect(screen.getByTestId('decide.outcome.expired')).toHaveTextContent(/ran out/);
});

test('opening a decided intro (409) says it is over', async () => {
  calls.open.mockRejectedValue(problem('already_decided', 409));
  await open();
  expect(screen.getByTestId('decide.error')).toHaveTextContent(/both made your choice/);
  expect(screen.getByTestId('decide.toChats')).toBeOnTheScreen();
});

test('from a link, before the intro was opened here: back to D6, which waits for the tap (P-1045)', async () => {
  clearArmedIntros();
  await open();
  expect(calls.open).not.toHaveBeenCalled();
  expect(mockRouter.replace).toHaveBeenCalledWith('/intro/0190f0f0-0000-7000-8000-0000000000a9');
});

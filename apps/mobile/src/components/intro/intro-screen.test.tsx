import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import IntroScreen from '@/app/intro/[matchId]/index';
import { discoveryCalls, type MatchSummary } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { introCalls } from '@/lib/intros';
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
const mockHaptic = jest.fn();
jest.mock('@/lib/haptics', () => ({ useHaptic: jest.fn(() => mockHaptic) }));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: { match: jest.fn() },
}));
jest.mock('@/lib/intros', () => ({
  ...jest.requireActual('@/lib/intros'),
  introCalls: { open: jest.fn(), sendText: jest.fn(), decide: jest.fn(), skip: jest.fn() },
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
  expect(calls.sendText).toHaveBeenCalledWith(SID, 'Hi Amaka');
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

test('10 s left: the double-soft haptic plays once', async () => {
  calls.open.mockResolvedValue(sessionFixture({ ends_at: new Date(NOW + 8_000).toISOString() }));
  await open();
  expect(screen.getByTestId('intro.clock')).toHaveTextContent('0:08 left');
  expect(mockHaptic).toHaveBeenCalledTimes(1);
  // The next tick: still under 10 s, no second haptic.
  jest.spyOn(Date, 'now').mockReturnValue(NOW + 1_000);
  await act(() => new Promise((r) => setTimeout(r, 1_100)));
  expect(screen.getByTestId('intro.clock')).toHaveTextContent('0:07 left');
  expect(mockHaptic).toHaveBeenCalledTimes(1);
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

test('ended: MF3 takes over', async () => {
  calls.open.mockResolvedValue(sessionFixture({ status: 'ended' }));
  await open();
  expect(mockRouter.replace).toHaveBeenCalledWith(`/intro/${MATCH_ID}/decide`);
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

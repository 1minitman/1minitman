import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import MatchScreen from '@/app/match/[id]';
import { CONVERSATIONS_KEY, FRESH_MATCHES_KEY } from '@/lib/chats';
import { discoveryCalls, type MatchSummary } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { SETTINGS_KEY } from '@/lib/settings';
import { useHaptic } from '@/lib/haptics';
import { introCalls } from '@/lib/intros';
import { NotificationsScreen } from '@/components/set-up/notifications-screen';
import { askForPush, pushAccess } from '@/lib/permissions/notifications';
import { profileCalls } from '@/lib/profile';

// MOD-07-MOB-07 (P-0677): D5 against a stand-in API and router.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ id: '0190f0f0-0000-7000-8000-0000000000a9' }),
  // P-1044: D5 leaves once its member is blocked here (lib/use-leave-if-blocked.test.tsx).
  useFocusEffect: jest.fn(),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
const mockHaptic = jest.fn();
jest.mock('@/lib/haptics', () => ({ useHaptic: jest.fn(() => mockHaptic) }));
const mockChime = jest.fn();
jest.mock('@/lib/chime', () => ({ playChime: () => mockChime() }));
const mockSettings = jest.fn();
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { settings: () => mockSettings() },
}));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: { deck: jest.fn(), react: jest.fn(), undo: jest.fn(), match: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
jest.mock('@/lib/intros', () => ({
  ...jest.requireActual('@/lib/intros'),
  introCalls: { open: jest.fn(), sendText: jest.fn(), decide: jest.fn(), skip: jest.fn() },
}));

// P-1192: what the system answered about push; null while it has never asked.
jest.mock('@/lib/permissions/notifications', () => ({
  PUSH_ACCESS_KEY: ['permissions', 'push'],
  pushAccess: jest.fn(),
  askForPush: jest.fn(),
  pushToken: jest.fn(async () => null),
}));
const push = jest.mocked(pushAccess);
const match = jest.mocked(discoveryCalls.match);
const entitlements = jest.mocked(profileCalls.entitlements);
const skip = jest.mocked(introCalls.skip);
const SID = '0190f0f0-0000-7000-8000-0000000000b1';
const CONV = '0190f0f0-0000-7000-8000-00000000c001';
const plan = (skipIntro: boolean) =>
  ({
    role: 'member',
    plan: skipIntro ? 'gold' : 'basic',
    is_verified: true,
    is_restricted: false,
    entitlements: { 'chat.skip_intro': skipIntro },
  }) as never;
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
const inHours = (hours: number, minutes: number) =>
  new Date(Date.now() + hours * 3_600_000 + minutes * 60_000 + 30_000).toISOString();
const VIEW = (extra: Partial<MatchSummary> = {}): MatchSummary => ({
  id: '0190f0f0-0000-7000-8000-0000000000a9',
  kind: 'match',
  status: 'active',
  intro_session_id: null,
  intro_expires_at: inHours(23, 41),
  created_at: new Date().toISOString(),
  other: {
    user_id: '0190f0f0-0000-7000-8000-0000000000d1',
    nickname: 'Amaka',
    age: 27,
    is_verified: true,
    photo_url: 'https://media.example.test/amaka.webp',
    distance_band: 'Within 5 km',
    shared_specs: [],
    active_now: false,
  },
  intro_status: null,
  decide_by: null,
  ...extra,
});

const tree = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <MatchScreen />
  </QueryClientProvider>
);
const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(tree(client));
  return client;
};

beforeEach(() => {
  jest.clearAllMocks();
  match.mockReset();
  skip.mockReset();
  entitlements.mockResolvedValue(plan(false));
  push.mockResolvedValue('granted');
  mockSettings.mockResolvedValue({ sounds_enabled: true });
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});

describe('D5 It’s a match', () => {
  it('shows the pair mark, the member and the intro time left; the success haptic plays once', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    match.mockResolvedValue(VIEW());
    await open();
    expect(await screen.findByText("It's a match!")).toBeOnTheScreen();
    // P-1076 (1MM-STD-03 section 7.4 rule 5): the match is said, once.
    expect(announce).toHaveBeenCalledWith("It's a match! Amaka, 27");
    expect(announce).toHaveBeenCalledTimes(1);
    expect(match).toHaveBeenCalledWith('0190f0f0-0000-7000-8000-0000000000a9');
    expect(screen.getByTestId('match.mark')).toBeOnTheScreen();
    expect(screen.getByText('Amaka, 27')).toBeOnTheScreen();
    expect(screen.getByTestId('match.photo', { includeHiddenElements: true }).props.source).toEqual(
      [{ uri: 'https://media.example.test/amaka.webp' }],
    );
    expect(screen.getByTestId('match.countdown')).toHaveTextContent(
      'Your intro is open for 23 h 41 min.',
    );
    expect(useHaptic).toHaveBeenCalledWith('success');
    expect(mockHaptic).toHaveBeenCalledTimes(1);
    // The match chime plays once with it when sounds are on (P-0668, GAP-MOD07-38).
    await waitFor(() => expect(mockChime).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/Skip intro/)).toBeNull();
  });

  it('with sounds off (the default) or unknown there is no chime', async () => {
    match.mockResolvedValue(VIEW());
    mockSettings.mockResolvedValue({ sounds_enabled: false });
    await open();
    expect(await screen.findByText("It's a match!")).toBeOnTheScreen();
    await waitFor(() => expect(mockSettings).toHaveBeenCalled());
    expect(mockHaptic).toHaveBeenCalledTimes(1);
    expect(mockChime).not.toHaveBeenCalled();
  });

  it('no chime while the settings load or when they fail', async () => {
    match.mockResolvedValue(VIEW());
    mockSettings.mockReturnValue(new Promise(() => {}));
    await open();
    expect(await screen.findByText("It's a match!")).toBeOnTheScreen();
    expect(mockChime).not.toHaveBeenCalled();
    await screen.unmount();

    mockSettings.mockRejectedValue(new Error('offline'));
    await open();
    expect(await screen.findByText("It's a match!")).toBeOnTheScreen();
    await waitFor(() => expect(mockSettings).toHaveBeenCalledTimes(2));
    expect(mockChime).not.toHaveBeenCalled();
  });

  it('the chime plays once, even when the screen draws again', async () => {
    match.mockResolvedValue(VIEW());
    const client = await open();
    await waitFor(() => expect(mockChime).toHaveBeenCalledTimes(1));
    // Sounds go off and on again while the screen is open, and it draws again: no second chime.
    mockSettings.mockResolvedValue({ sounds_enabled: false });
    await act(() => client.refetchQueries({ queryKey: SETTINGS_KEY }));
    await waitFor(() =>
      expect(client.getQueryData(SETTINGS_KEY)).toEqual({ sounds_enabled: false }),
    );
    mockSettings.mockResolvedValue({ sounds_enabled: true });
    await act(() => client.refetchQueries({ queryKey: SETTINGS_KEY }));
    await waitFor(() =>
      expect(client.getQueryData(SETTINGS_KEY)).toEqual({ sounds_enabled: true }),
    );
    await screen.rerender(tree(client));
    expect(await screen.findByText("It's a match!")).toBeOnTheScreen();
    expect(mockChime).toHaveBeenCalledTimes(1);
  });

  it('a maybe is MF1 two-sided: both a little curious; Later says how long the intro waits (P-0884)', async () => {
    match.mockResolvedValue(VIEW({ kind: 'maybe', intro_session_id: SID }));
    await open();
    expect(await screen.findByTestId('screen.MF1')).toBeOnTheScreen();
    expect(screen.getByTestId('match.title')).toHaveTextContent("You're both a little curious");
    expect(screen.getByTestId('match.startIntro')).toBeOnTheScreen();
    const later = screen.getByTestId('maybe.later');
    expect(later).toHaveTextContent('Later · your intro waits 23 h 41 min');
    await fireEvent.press(later);
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('a match is not a maybe: no Later, even with an intro open', async () => {
    match.mockResolvedValue(VIEW({ kind: 'match', intro_session_id: SID }));
    await open();
    expect(await screen.findByTestId('screen.D5')).toBeOnTheScreen();
    expect(screen.queryByTestId('maybe.later')).toBeNull();
  });

  it('Keep browsing goes back to the deck', async () => {
    match.mockResolvedValue(VIEW());
    await open();
    await fireEvent.press(await screen.findByTestId('match.keepBrowsing'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('a match no longer there says so, with a way back', async () => {
    match.mockRejectedValue(
      new AppError({
        reason: 'not_found',
        status: 404,
        requestId: 'req-1',
        retry: 'never',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await open();
    expect(await screen.findByText("This match isn't available any more.")).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('match.back'));
    expect(mockRouter.back).toHaveBeenCalled();
    expect(mockHaptic).not.toHaveBeenCalled();
    expect(mockChime).not.toHaveBeenCalled();
  });

  it('another failure shows its message', async () => {
    match.mockRejectedValue(
      new AppError({
        reason: 'dependency_unavailable',
        status: 503,
        requestId: 'req-1',
        retry: 'backoff',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await open();
    expect(await screen.findByTestId('match.error')).toBeOnTheScreen();
  });

  it('loads with a skeleton', async () => {
    match.mockReturnValue(new Promise<MatchSummary>(() => {}));
    await open();
    expect(screen.getByTestId('match.loading')).toBeOnTheScreen();
  });

  it('with an intro: Start opens D6; Keep browsing is the second choice', async () => {
    match.mockResolvedValue(VIEW({ intro_session_id: SID }));
    await open();
    await fireEvent.press(await screen.findByTestId('match.startIntro'));
    expect(mockRouter.push).toHaveBeenCalledWith('/intro/0190f0f0-0000-7000-8000-0000000000a9');
    expect(screen.getByTestId('match.keepBrowsing')).toBeOnTheScreen();
    expect(screen.queryByTestId('match.skipIntro')).toBeNull();
  });

  it('without an intro session there is nothing to start or skip', async () => {
    match.mockResolvedValue(VIEW());
    entitlements.mockResolvedValue(plan(true));
    await open();
    expect(await screen.findByTestId('match.keepBrowsing')).toBeOnTheScreen();
    await waitFor(() => expect(entitlements).toHaveBeenCalled());
    expect(screen.queryByTestId('match.startIntro')).toBeNull();
    expect(screen.queryByTestId('match.skipIntro')).toBeNull();
  });

  it('Skip (chat.skip_intro) opens the chat (D9) and reads both lists again', async () => {
    match.mockResolvedValue(VIEW({ intro_session_id: SID }));
    entitlements.mockResolvedValue(plan(true));
    skip.mockResolvedValue({ outcome: 'skipped_to_chat', conversation_id: CONV });
    const client = await open();
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    await fireEvent.press(await screen.findByTestId('match.skipIntro'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith(`/chat/${CONV}`));
    expect(skip).toHaveBeenCalledWith(SID, expect.any(String));
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      FRESH_MATCHES_KEY,
      CONVERSATIONS_KEY,
    ]);
  });

  it('Skip past the Gold soft cap shows the fair-use notice before leaving', async () => {
    match.mockResolvedValue(VIEW({ intro_session_id: SID }));
    entitlements.mockResolvedValue(plan(true));
    skip.mockResolvedValue({
      outcome: 'skipped_to_chat',
      conversation_id: CONV,
      notice: { key: 'chat.fair_use' },
    });
    await open();
    await fireEvent.press(await screen.findByTestId('match.skipIntro'));
    expect(await screen.findByTestId('match.fairUse')).toHaveTextContent(
      /opened a lot of new chats/,
    );
    expect(mockRouter.replace).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('match.toChat'));
    expect(mockRouter.replace).toHaveBeenCalledWith(`/chat/${CONV}`);
  });

  it('Skip waits for the entitlements: none while they load or when they fail', async () => {
    match.mockResolvedValue(VIEW({ intro_session_id: SID }));
    entitlements.mockReturnValue(new Promise(() => {}));
    await open();
    expect(await screen.findByTestId('match.startIntro')).toBeOnTheScreen();
    expect(screen.queryByTestId('match.skipIntro')).toBeNull();
    await screen.unmount();
    entitlements.mockRejectedValue(problem('internal', 500));
    await open();
    expect(await screen.findByTestId('match.startIntro')).toBeOnTheScreen();
    await waitFor(() => expect(entitlements).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('match.skipIntro')).toBeNull();
  });

  it('a refused Skip says why and stays', async () => {
    match.mockResolvedValue(VIEW({ intro_session_id: SID }));
    entitlements.mockResolvedValue(plan(true));
    skip.mockRejectedValue(problem('conversation_limit', 403));
    await open();
    await fireEvent.press(await screen.findByTestId('match.skipIntro'));
    expect(await screen.findByTestId('match.skipFailed')).toBeOnTheScreen();
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(screen.getByTestId('match.skipIntro')).toBeEnabled();
  });

  it('409 already_decided on Skip (P-1028, TRX-804, M16): the match is read again; Skip and Start go', async () => {
    match.mockResolvedValueOnce(VIEW({ intro_session_id: SID, intro_status: 'live' }));
    match.mockResolvedValue(VIEW({ intro_session_id: SID, intro_status: 'decided' }));
    entitlements.mockResolvedValue(plan(true));
    skip.mockRejectedValue(problem('already_decided', 409));
    await open();
    await fireEvent.press(await screen.findByTestId('match.skipIntro'));
    expect(await screen.findByTestId('match.skipFailed')).toHaveTextContent(
      /already made your choice/,
    );
    await waitFor(() => expect(screen.queryByTestId('match.skipIntro')).toBeNull());
    expect(screen.queryByTestId('match.startIntro')).toBeNull();
    expect(match).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('match.keepBrowsing')).toBeOnTheScreen();
  });

  // P-1192 (TRX-966, store S12): the plan's D5 row, "Get notified when Zara replies", routes to C7.
  it('push never asked: "Get notified when Amaka replies" opens C7', async () => {
    push.mockResolvedValue(null);
    match.mockResolvedValue(VIEW());
    await open();
    const link = await screen.findByTestId('match.getNotified');
    expect(link).toHaveTextContent('Get notified when Amaka replies');
    await fireEvent.press(link);
    expect(mockRouter.push).toHaveBeenCalledWith('/notifications');
  });

  it.each(['granted', 'denied', 'provisional'] as const)(
    'push already %s: no link to C7',
    async (answer) => {
      push.mockResolvedValue(answer);
      match.mockResolvedValue(VIEW());
      await open();
      await screen.findByTestId('match.keepBrowsing');
      await waitFor(() => expect(push).toHaveBeenCalled());
      expect(screen.queryByTestId('match.getNotified')).toBeNull();
    },
  );

  it('no link while the answer loads or when it fails', async () => {
    push.mockRejectedValue(new Error('no module'));
    match.mockResolvedValue(VIEW());
    await open();
    await screen.findByTestId('match.keepBrowsing');
    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(screen.queryByTestId('match.getNotified')).toBeNull();
  });

  // Review of #1148: back from C7 is router.back(), so D5 stays mounted; the answer is read again
  // because C7 marks it stale, not because the app changed state (Android's dialog does not).
  it('answered on C7 while D5 stays mounted: back on D5 the link is gone', async () => {
    push.mockResolvedValue(null);
    jest.mocked(askForPush).mockResolvedValue('granted');
    match.mockResolvedValue(VIEW());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(
      <QueryClientProvider client={client}>
        <MatchScreen />
        <NotificationsScreen platform="android" />
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('match.getNotified')).toBeOnTheScreen();
    push.mockResolvedValue('granted');
    await fireEvent.press(screen.getByTestId('notifications.allow'));
    await waitFor(() => expect(screen.queryByTestId('match.getNotified')).toBeNull());
    expect(askForPush).toHaveBeenCalledTimes(1);
  });
});

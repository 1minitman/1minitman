import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import MatchScreen from '@/app/match/[id]';
import { discoveryCalls, type MatchSummary } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { SETTINGS_KEY } from '@/lib/settings';
import { useHaptic } from '@/lib/haptics';

// MOD-07-MOB-07 (P-0677): D5 against a stand-in API and router.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ id: '0190f0f0-0000-7000-8000-0000000000a9' }),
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

const match = jest.mocked(discoveryCalls.match);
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
  mockSettings.mockResolvedValue({ sounds_enabled: true });
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});

describe('D5 It’s a match', () => {
  it('shows the pair mark, the member and the intro time left; the success haptic plays once', async () => {
    match.mockResolvedValue(VIEW());
    await open();
    expect(await screen.findByText("It's a match!")).toBeOnTheScreen();
    expect(match).toHaveBeenCalledWith('0190f0f0-0000-7000-8000-0000000000a9');
    expect(screen.getByTestId('match.mark')).toBeOnTheScreen();
    expect(screen.getByText('Amaka, 27')).toBeOnTheScreen();
    expect(screen.getByTestId('match.photo').props.source).toEqual({
      uri: 'https://media.example.test/amaka.webp',
    });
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

  it('a maybe reads as a maybe', async () => {
    match.mockResolvedValue(VIEW({ kind: 'maybe' }));
    await open();
    expect(await screen.findByText("It's a maybe.")).toBeOnTheScreen();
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
});

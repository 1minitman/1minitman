import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { AccessibilityInfo, Dimensions } from 'react-native';
import SpecProfileScreen, { PHOTO_WINDOW } from '@/app/spec/[id]';
import { discoveryCalls, react, type SpecProfile } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { profileCalls } from '@/lib/profile';
import { noteBlocked, noteUnblocked } from '@/lib/safety';
import { useDeckStore } from '@/stores/deck';

// MOD-07-MOB-05 (P-0678): D4 against a stand-in API and router.
const ID = '0190f0f0-0000-7000-8000-0000000000d1';
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
let mockParams: Record<string, string> = { id: ID, tab: 'international' };
// A focus is a mount here: the screen is focused once, as it opens (P-0981 reads it on focus).
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  useFocusEffect: (effect: () => void) => jest.requireActual('react').useEffect(effect, [effect]),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
// P-1186: the member's data saver, from its own hook (tested in lib/data-saver.test.tsx).
let mockDataSaver = false;
jest.mock('@/lib/data-saver', () => ({ useDataSaver: () => mockDataSaver }));
const mockPlayer = { play: jest.fn(), pause: jest.fn(), seekTo: jest.fn(async () => {}) };
const mockStatus = { playing: false };
const mockSources: unknown[] = [];
const mockVideo = { play: jest.fn(), pause: jest.fn(), muted: false, loop: true };
const mockVideoSources: unknown[] = [];
jest.mock('expo-video', () => {
  const { View } = jest.requireActual('react-native');
  return {
    useVideoPlayer: (source: unknown, setup?: (player: typeof mockVideo) => void) => {
      mockVideoSources.push(source);
      setup?.(mockVideo);
      return mockVideo;
    },
    VideoView: (props: Record<string, unknown>) => <View {...props} />,
  };
});
jest.mock('expo-audio', () => ({
  useAudioPlayer: (source: unknown) => {
    mockSources.push(source);
    return mockPlayer;
  },
  useAudioPlayerStatus: () => mockStatus,
}));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: {
    deck: jest.fn(),
    react: jest.fn(),
    undo: jest.fn(),
    match: jest.fn(),
    spec: jest.fn(),
    hide: jest.fn(),
  },
  react: jest.fn(),
}));

jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
const entitlements = jest.mocked(profileCalls.entitlements);
const plan = (perWeek: number) =>
  ({
    role: 'member',
    plan: perWeek > 0 ? 'gold' : 'premium',
    is_verified: true,
    is_restricted: false,
    entitlements: { 'direct_specs.per_week': perWeek },
  }) as never;
const calls = jest.mocked(discoveryCalls);
const reactTo = jest.mocked(react);
const PROFILE: SpecProfile = {
  user_id: ID,
  nickname: 'Amaka',
  age: 27,
  is_verified: true,
  intention: 'long_term',
  photo_urls: ['https://media.example.test/1.webp', 'https://media.example.test/2.webp'],
  interests: ['Afrobeats'],
  bio: 'Books and jollof.',
  distance_band: 'Within 5 km',
  shared_specs: ['Books'],
  // P-0786: D4's clip and prompts (GAP-MOD07-12).
  clip: null,
  prompts: [],
};
const refusal = (reason: string, status: number) =>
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

const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <SpecProfileScreen />
    </QueryClientProvider>,
  );
};

// P-1221 (TRX-995): fake timers, so the sheet's 350 ms focus move (a11y-focus) runs here, not after the test.
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockDataSaver = false;
  mockStatus.playing = false;
  mockSources.length = 0;
  mockVideoSources.length = 0;
  Object.assign(mockVideo, { muted: false, loop: true });
  for (const mock of [calls.spec, calls.hide, reactTo]) mock.mockReset();
  mockParams = { id: ID, tab: 'international' };
  entitlements.mockResolvedValue(plan(0));
  useDeckStore.setState({ gone: new Set() });
  noteUnblocked(ID);
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  calls.spec.mockResolvedValue(PROFILE);
});
afterEach(() => {
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});

describe('D4 after H4 blocked its member (P-0981)', () => {
  it('back in focus, it goes back to the deck without the card, never the "not available" state', async () => {
    noteBlocked(ID);
    await open();
    await waitFor(() => expect(mockRouter.back).toHaveBeenCalledTimes(1));
    expect(useDeckStore.getState().gone.has(ID)).toBe(true);
  });

  it('a profile that was not blocked here (or was undone) stays open', async () => {
    noteBlocked(ID);
    noteUnblocked(ID);
    await open();
    expect(await screen.findByText('Amaka, 27')).toBeOnTheScreen();
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(useDeckStore.getState().gone.has(ID)).toBe(false);
  });
});

describe('D4 a spec profile', () => {
  it('shows what the API returns: photos, name, verified, band, intention, bio, shared, interests', async () => {
    await open();
    expect(await screen.findByText('Amaka, 27')).toBeOnTheScreen();
    expect(calls.spec).toHaveBeenCalledWith(ID);
    expect(screen.getByTestId('spec.photo.0').props.accessibilityLabel).toBe(
      'Photo 1 of 2 of Amaka',
    );
    expect(screen.getByTestId('spec.photoCount')).toHaveTextContent('Photo 1 of 2');
    expect(screen.getByTestId('spec.verified')).toBeOnTheScreen();
    expect(screen.getByTestId('spec.distance')).toHaveTextContent('Within 5 km');
    expect(screen.getByText('Long-term')).toBeOnTheScreen();
    expect(screen.getByText('Books and jollof.')).toBeOnTheScreen();
    expect(screen.getByText('Books')).toBeOnTheScreen();
    expect(screen.getByText('Afrobeats')).toBeOnTheScreen();
    expect(screen.queryByText(/Block|Report/)).toBeNull();
  });

  it('a sparse profile shows only what it has', async () => {
    calls.spec.mockResolvedValue({
      ...PROFILE,
      photo_urls: [PROFILE.photo_urls[0]!],
      intention: null,
      bio: null,
      interests: [],
      shared_specs: [],
      distance_band: null,
      is_verified: false,
    });
    await open();
    await screen.findByText('Amaka, 27');
    for (const id of [
      'spec.photoCount',
      'spec.verified',
      'spec.distance',
      'spec.intention',
      'spec.bio',
      'spec.shared',
      'spec.interests',
    ]) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });

  it('a reaction from here uses the tab the card came from, and goes back without the card', async () => {
    reactTo.mockResolvedValue({ sent: true, result: { reaction_id: 'r', replayed: false } });
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.getByTestId('spec.react.like').props.accessibilityLabel).toBe('Like Amaka');
    await fireEvent.press(screen.getByTestId('spec.react.like'));
    await waitFor(() => expect(reactTo).toHaveBeenCalledWith(PROFILE, 'like', 'international'));
    expect(mockRouter.back).toHaveBeenCalled();
    expect(useDeckStore.getState().gone.has(ID)).toBe(true);
  });

  it('a match from here opens D5 in its place', async () => {
    reactTo.mockResolvedValue({
      sent: true,
      result: {
        reaction_id: 'r',
        replayed: false,
        match: { id: 'm1', kind: 'match', intro_session_id: null },
      },
    });
    mockParams = { id: ID };
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.react.somewhat'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/match/m1'));
    expect(reactTo).toHaveBeenCalledWith(PROFILE, 'somewhat', 'for_you');
  });

  it('opened from Likes, a reaction says it came from Likes (P-0698)', async () => {
    reactTo.mockResolvedValue({ sent: true, result: { reaction_id: 'r', replayed: false } });
    mockParams = { id: ID, tab: 'likes' };
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.react.like'));
    await waitFor(() => expect(reactTo).toHaveBeenCalledWith(PROFILE, 'like', 'likes'));
  });

  it('an unknown surface falls back to For you', async () => {
    reactTo.mockResolvedValue({ sent: true, result: { reaction_id: 'r', replayed: false } });
    mockParams = { id: ID, tab: 'spotlight' };
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.react.pass'));
    await waitFor(() => expect(reactTo).toHaveBeenCalledWith(PROFILE, 'pass', 'for_you'));
  });

  it('a refused reaction stays here and says why', async () => {
    reactTo.mockRejectedValue(refusal('quota_exhausted', 402));
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.react.like'));
    expect(await screen.findByTestId('spec.failure')).toBeOnTheScreen();
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('P-1274 (G2): More says whose options they are; it still reads More and opens the sheet', async () => {
    await open();
    await screen.findByText('Amaka, 27');
    const more = screen.getByRole('button', { name: 'Options for Amaka' });
    expect(more).toHaveTextContent('More');
    await fireEvent.press(more);
    expect(screen.getByTestId('spec.actions')).toBeOnTheScreen();
  });

  it('P-1274 (G3): the header has no empty heading for a screen reader to stop on', async () => {
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.getByRole('button', { name: 'Back' })).toBeOnTheScreen();
    expect(screen.queryAllByRole('header').filter((el) => !el.props.children)).toEqual([]);
  });

  it('Hide, from the actions sheet: out of the deck, back, the member not told', async () => {
    calls.hide.mockResolvedValue();
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.more'));
    expect(
      screen.getByText("They won't show in My Specs again. They aren't told."),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('spec.hide'));
    await waitFor(() => expect(calls.hide).toHaveBeenCalledWith(ID));
    expect(useDeckStore.getState().gone.has(ID)).toBe(true);
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('the prompt answers in position order: the prompt, then the text or a voice answer to play (P-0860)', async () => {
    const answer = (position: number, over: Record<string, unknown>) => ({
      id: `0190f0f0-0000-7000-8000-00000000a00${position}`,
      position,
      prompt_id: position,
      text_key: 'pm8.prompt',
      kind: 'text' as const,
      text: null,
      voice_url: null,
      voice_url_expires_at: null,
      voice_duration_ms: null,
      ...over,
    });
    calls.spec.mockResolvedValue({
      ...PROFILE,
      prompts: [
        answer(2, {
          kind: 'voice',
          voice_url: 'https://media.example.test/v.m4a',
          voice_url_expires_at: '2026-12-22T13:00:00.000Z',
          voice_duration_ms: 7200,
        }),
        answer(1, { text: 'Jollof, always.' }),
      ],
    });
    await open();
    await screen.findByText('Amaka, 27');
    const shown = screen.getAllByTestId(/^spec\.prompt\.\d$/).map((el) => el.props.testID);
    expect(shown).toEqual(['spec.prompt.1', 'spec.prompt.2']);
    expect(screen.getByTestId('spec.prompt.text.1')).toHaveTextContent('Jollof, always.');
    expect(screen.getByTestId('spec.prompt.voice.2')).toHaveTextContent('Voice answer, 8 s');
    expect(mockSources).toContain('https://media.example.test/v.m4a');
    expect(mockPlayer.play).not.toHaveBeenCalled();
    const play = screen.getByTestId('spec.prompt.play.2');
    expect(play.props.accessibilityLabel).toMatch(/^Play the voice answer to “/);
    await fireEvent.press(play);
    expect(mockPlayer.seekTo).toHaveBeenCalledWith(0);
    expect(mockPlayer.play).toHaveBeenCalledTimes(1);
  });

  it('with Gold each answer can be replied to with a Direct Spec (P-0840); without it, no reply', async () => {
    const prompt = {
      id: '0190f0f0-0000-7000-8000-00000000a001',
      position: 1,
      prompt_id: 1,
      text_key: 'pm8.prompt',
      kind: 'text' as const,
      text: 'Jollof, always.',
      voice_url: null,
      voice_url_expires_at: null,
      voice_duration_ms: null,
    };
    calls.spec.mockResolvedValue({ ...PROFILE, prompts: [prompt] });
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.queryByTestId('spec.prompt.reply.1')).toBeNull();
    await screen.unmount();
    entitlements.mockResolvedValue(plan(20));
    await open();
    await screen.findByText('Amaka, 27');
    const reply = await screen.findByTestId('spec.prompt.reply.1');
    expect(reply.props.accessibilityLabel).toMatch(/^Reply to “.+” with a Direct Spec$/);
    await fireEvent.press(reply);
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/direct-spec/[userId]',
      params: { userId: ID, promptAnswerId: prompt.id },
    });
  });

  it('a playing voice answer offers Stop; no prompts, no section', async () => {
    mockStatus.playing = true;
    calls.spec.mockResolvedValue({
      ...PROFILE,
      prompts: [
        {
          id: '0190f0f0-0000-7000-8000-00000000a001',
          position: 1,
          prompt_id: 1,
          text_key: 'pm8.prompt',
          kind: 'voice',
          text: null,
          voice_url: 'https://media.example.test/v.m4a',
          voice_url_expires_at: '2026-12-22T13:00:00.000Z',
          voice_duration_ms: null,
        },
      ],
    });
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.getByTestId('spec.prompt.voice.1')).toHaveTextContent('Voice answer');
    await fireEvent.press(screen.getByTestId('spec.prompt.play.1'));
    expect(mockPlayer.pause).toHaveBeenCalled();
    expect(mockPlayer.play).not.toHaveBeenCalled();
    await screen.unmount();
    calls.spec.mockResolvedValue(PROFILE);
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.queryByTestId('spec.prompts')).toBeNull();
  });

  it('with Gold the sheet starts with a Direct Spec (D11, P-0815); without it there is none', async () => {
    calls.spec.mockResolvedValue(PROFILE);
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.more'));
    expect(screen.queryByTestId('spec.directSpec')).toBeNull();
    await screen.unmount();
    entitlements.mockResolvedValue(plan(20));
    await open();
    await screen.findByText('Amaka, 27');
    await waitFor(() => expect(entitlements).toHaveBeenCalledTimes(2));
    await fireEvent.press(screen.getByTestId('spec.more'));
    await fireEvent.press(await screen.findByTestId('spec.directSpec'));
    expect(mockRouter.push).toHaveBeenCalledWith(`/direct-spec/${ID}`);
    expect(screen.queryByTestId('spec.actions')).toBeNull();
  });

  it('P-1186: data saver on, only the first photo loads by itself; the others load when tapped', async () => {
    mockDataSaver = true;
    const urls = [1, 2, 3].map((n) => `https://media.example.test/${n}.webp`);
    calls.spec.mockResolvedValue({ ...PROFILE, photo_urls: urls });
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.getByTestId('spec.photo.0')).toBeOnTheScreen();
    // The neighbour is not loaded ahead, as it is without data saver.
    expect(screen.queryByTestId('spec.photo.1')).toBeNull();
    expect(screen.getByTestId('spec.photo.1.load')).toHaveProp(
      'accessibilityLabel',
      'Photo 2 of 3 of Amaka, Tap to load',
    );
    expect(screen.getByTestId('spec.photo.2.load')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('spec.photo.2.load'));
    expect(screen.getByTestId('spec.photo.2')).toBeOnTheScreen();
    expect(screen.getByTestId('spec.photo.1.load')).toBeOnTheScreen();
  });

  it('P-1186: data saver on, the clip has no player until it is tapped', async () => {
    mockDataSaver = true;
    calls.spec.mockResolvedValue({
      ...PROFILE,
      clip: {
        url: 'https://media.example.test/clip.mp4',
        url_expires_at: '2026-12-22T13:00:00.000Z',
        duration_ms: 12_400,
      },
    });
    mockVideoSources.length = 0;
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.queryByTestId('spec.clip.video')).toBeNull();
    expect(mockVideoSources).toEqual([]);
    expect(screen.getByTestId('spec.clip.label')).toHaveTextContent("Amaka's clip, 13 s");
    await fireEvent.press(screen.getByTestId('spec.clip.load'));
    expect(screen.getByTestId('spec.clip.video')).toBeOnTheScreen();
    expect(mockVideoSources).toContain('https://media.example.test/clip.mp4');
    expect(mockVideo.play).not.toHaveBeenCalled();
  });

  it('the clip (P-0861): muted, never playing by itself, labelled with its length; none, nothing', async () => {
    calls.spec.mockResolvedValue({
      ...PROFILE,
      clip: {
        url: 'https://media.example.test/clip.mp4',
        url_expires_at: '2026-12-22T13:00:00.000Z',
        duration_ms: 12_400,
      },
    });
    await open();
    await screen.findByText('Amaka, 27');
    expect(mockVideoSources).toContain('https://media.example.test/clip.mp4');
    expect(mockVideo.muted).toBe(true);
    expect(mockVideo.loop).toBe(false);
    expect(mockVideo.play).not.toHaveBeenCalled();
    expect(screen.getByTestId('spec.clip.video').props.nativeControls).toBe(true);
    expect(screen.getByTestId('spec.clip.label')).toHaveTextContent("Amaka's clip, 13 s");
    expect(screen.getByTestId('spec.clip.video').props.accessibilityLabel).toBe(
      "Amaka's clip, 13 s",
    );
    await screen.unmount();
    calls.spec.mockResolvedValue(PROFILE);
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.queryByTestId('spec.clip')).toBeNull();
  });

  it('Block and Report open H4 and H3 for this person, from this surface (P-0750)', async () => {
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.more'));
    expect(screen.getByTestId('spec.block')).toHaveTextContent('Block Amaka');
    await fireEvent.press(screen.getByTestId('spec.block'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/block/[userId]',
      params: { userId: ID, surface: 'spec_profile' },
    });
    expect(screen.queryByTestId('spec.actions')).toBeNull();
    await fireEvent.press(screen.getByTestId('spec.more'));
    expect(screen.getByTestId('spec.report')).toHaveTextContent('Report Amaka');
    await fireEvent.press(screen.getByTestId('spec.report'));
    expect(mockRouter.push).toHaveBeenLastCalledWith({
      pathname: '/report/[userId]',
      params: { userId: ID, context: 'spec_profile' },
    });
    expect(calls.hide).not.toHaveBeenCalled();
  });

  it('a refused hide says why; the sheet closes', async () => {
    calls.hide.mockRejectedValue(refusal('dependency_unavailable', 503));
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.more'));
    await fireEvent.press(screen.getByTestId('spec.actions.close'));
    expect(screen.queryByTestId('spec.actions')).toBeNull();
    await fireEvent.press(screen.getByTestId('spec.more'));
    await fireEvent.press(screen.getByTestId('spec.hide'));
    expect(await screen.findByTestId('spec.failure')).toBeOnTheScreen();
  });

  it('without the Black Badge: verify to see, with no button (GAP-MOD07-37)', async () => {
    calls.spec.mockRejectedValue(refusal('entitlement', 403));
    await open();
    expect(await screen.findByText('Verify to see full profiles.')).toBeOnTheScreen();
    expect(screen.queryByTestId('spec.reactions')).toBeNull();
  });

  it('a profile not available says so; another failure shows its message', async () => {
    calls.spec.mockRejectedValueOnce(refusal('not_found', 404));
    await open();
    expect(await screen.findByText("This profile isn't available.")).toBeOnTheScreen();
  });

  it('another failure shows its message', async () => {
    calls.spec.mockRejectedValueOnce(refusal('dependency_unavailable', 503));
    await open();
    expect(await screen.findByTestId('spec.unavailable')).toBeOnTheScreen();
  });

  it('loads with a skeleton', async () => {
    calls.spec.mockReturnValue(new Promise<SpecProfile>(() => {}));
    await open();
    expect(screen.getByTestId('spec.loading')).toBeOnTheScreen();
  });

  it('with reduced motion the actions sheet fades in, never slides (P-1077)', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    await open();
    await screen.findByText('Amaka, 27');
    await fireEvent.press(screen.getByTestId('spec.more'));
    // The sheet's own host element, up to the Modal that presents it.
    type HostNode = { props: { animationType?: string }; parent: HostNode | null };
    let node: HostNode | null = screen.getByTestId('spec.actions') as unknown as HostNode;
    while (node && node.props.animationType === undefined) node = node.parent;
    expect(node?.props.animationType).toBe('fade');
  });

  it('shows each photo at the card size, keyed by its media id; the URL when there is no size (P-1104)', async () => {
    const media = '0190f0f0-0000-7000-8000-0000000000aa';
    calls.spec.mockResolvedValue({
      ...PROFILE,
      photo_variants_list: [
        { media_id: media, avatar: null, card: 'https://m.test/1-card.webp', full: null },
        { media_id: media.replace('aa', 'ab'), avatar: null, card: null, full: null },
      ],
    });
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.getByTestId('spec.photo.0').props.source).toEqual([
      { uri: 'https://m.test/1-card.webp', cacheKey: `${media}:card` },
    ]);
    expect(screen.getByTestId('spec.photo.1').props.source).toEqual([
      { uri: PROFILE.photo_urls[1], cacheKey: `${media.replace('aa', 'ab')}:original` },
    ]);
  });

  it('loads the photo shown and its neighbours only, never all at once (P-1103)', async () => {
    const urls = [1, 2, 3, 4].map((n) => `https://media.example.test/${n}.webp`);
    calls.spec.mockResolvedValue({ ...PROFILE, photo_urls: urls });
    await open();
    await screen.findByText('Amaka, 27');
    expect(screen.getByTestId('spec.photo.0')).toBeOnTheScreen();
    expect(screen.getByTestId('spec.photo.1')).toBeOnTheScreen();
    expect(screen.getByTestId('spec.photo.2.later')).toBeOnTheScreen();
    expect(screen.getByTestId('spec.photo.3.later')).toBeOnTheScreen();
    expect(screen.getByTestId('spec.photo.3.later')).toHaveProp(
      'accessibilityLabel',
      'Photo 4 of 4 of Amaka',
    );
    // Paged to the third photo: the first is let go, the fourth comes in.
    await fireEvent(screen.getByTestId('spec.photos'), 'momentumScrollEnd', {
      nativeEvent: { contentOffset: { x: 2 * Dimensions.get('window').width, y: 0 } },
    });
    expect(screen.getByTestId('spec.photo.0.later')).toBeOnTheScreen();
    expect(screen.getByTestId('spec.photo.3')).toBeOnTheScreen();
    expect(PHOTO_WINDOW).toBe(1);
  });
});

// P-1295 (TRX-1069): D4's More (Hide, Block, Report) lay mostly past the right edge on an iPhone
// 16e and an Android Pixel 7: the header's title area grew to the whole row. Jest does not lay
// views out, so this holds the structure that keeps it on screen; the bounds are checked on
// devices (375, 390 and 430 pt, text scale 1 and 1.5).
describe('P-1295: D4 header', () => {
  it('the title area takes only the room left; More keeps its own size, outside it', async () => {
    await open();
    const more = await screen.findByTestId('spec.more');
    const box = screen.getByTestId('spec.moreBox');
    expect(box.props.className).toContain('shrink-0');
    expect(within(box).getByTestId('spec.more')).toBe(more);
    const header = screen.getByTestId('spec.header');
    const titleArea = header.children.find(
      (child) => typeof child !== 'string' && child.props.className?.includes('flex-1'),
    );
    expect(titleArea && typeof titleArea !== 'string' ? titleArea.props.className : '').toContain(
      'min-w-0',
    );
    expect(within(header).getByTestId('nav.back')).toBeOnTheScreen();
  });
});

// P-1296 (TRX-1070): D4's bar broke "Somewhat" mid-word ("Somewh / at") on a 390 pt phone at
// the ordinary size: three equal thirds were too narrow. Jest does not lay views out, so this holds
// the structure; the one-line labels are checked on devices (375, 390 and 430 pt).
describe('P-1296: D4 reaction bar', () => {
  const window = Dimensions.get('window');
  const screenSize = Dimensions.get('screen');
  const scale = (fontScale: number) =>
    act(() =>
      Dimensions.set({ window: { ...window, fontScale }, screen: { ...screenSize, fontScale } }),
    );
  afterEach(() => act(() => Dimensions.set({ window, screen: screenSize })));

  it('at the ordinary size: a wrapping row, each button at least its label wide (no equal thirds)', async () => {
    await scale(1);
    await open();
    const bar = await screen.findByTestId('spec.reactions');
    expect(bar.props.className).toContain('flex-row');
    expect(bar.props.className).toContain('flex-wrap');
    for (const kind of ['pass', 'somewhat', 'like']) {
      const holder = screen.getByTestId(`spec.react.${kind}`).parent?.parent;
      expect(holder?.props.className ?? '').not.toContain('flex-1');
    }
  });

  it('at a large text size the buttons stack one per row, as on D1', async () => {
    await scale(1.5);
    await open();
    const bar = await screen.findByTestId('spec.reactions');
    expect(bar.props.className).not.toContain('flex-row');
    expect(screen.getByTestId('spec.react.somewhat')).toBeOnTheScreen();
  });
});

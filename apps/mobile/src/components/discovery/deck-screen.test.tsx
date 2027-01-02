import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { AccessibilityInfo, Dimensions, StyleSheet } from 'react-native';
import {
  GestureHandlerRootView,
  State,
  type PanGestureHandler,
} from 'react-native-gesture-handler';
import { fireGestureHandler, getByGestureTestId } from 'react-native-gesture-handler/jest-utils';
import SpecsScreen from '@/app/(tabs)/specs';
import { LARGE_TEXT_SCALE } from '@/lib/text-scale';
import { MIN_CARD_PHOTO, cardPhotoHeight } from '@/components/discovery/spec-card';
import { discoveryCalls, react, type Deck, type SpecCard } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { useDeckStore } from '@/stores/deck';
import { useMenuStore } from '@/stores/menu';

// MOD-07-MOB-01 (P-0676): D1 against a stand-in API.
const mockPrefetch = jest.fn();
// P-1186: the member's data saver, from its own hook (tested in lib/data-saver.test.tsx).
let mockDataSaver = false;
jest.mock('@/lib/data-saver', () => ({ useDataSaver: () => mockDataSaver }));
jest.mock('@/lib/image-cache', () => ({
  ...jest.requireActual('@/lib/image-cache'),
  prefetchPhotos: (urls: string[]) => mockPrefetch(urls),
}));
jest.mock('@/components/set-up/first-run-coach', () => ({ FirstRunCoach: () => null }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), setParams: jest.fn() };
let mockParams: { tab?: string } = {};
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
}));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  discoveryCalls: { deck: jest.fn(), react: jest.fn(), undo: jest.fn() },
  react: jest.fn(),
}));

const calls = jest.mocked(discoveryCalls);
const reactTo = jest.mocked(react);
/** An Undo window still open when the test runs. */
const soon = () => new Date(Date.now() + 10_000).toISOString();
const card = (n: number, extra: Partial<SpecCard> = {}): SpecCard => ({
  user_id: `0190f0f0-0000-7000-8000-00000000000${n}`,
  nickname: ['Amaka', 'Bisi', 'Chidi', 'Dayo', 'Ese'][n - 1]!,
  age: 25 + n,
  is_verified: n === 1,
  photo_url: null,
  distance_band: 'Within 5 km',
  shared_specs: n === 1 ? ['Books', 'Jollof'] : [],
  active_now: n === 1,
  ...extra,
});
const deckOf = (cards: SpecCard[], extra: Partial<Deck> = {}): Deck => ({
  tab: 'for_you',
  cards,
  quota: { used: 3, limit: 30 },
  next_cursor: null,
  ...extra,
});
const problem = (reason: string, status: number, upsell: string | null = null) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: status >= 500 ? 'backoff' : 'never',
    fields: [],
    upsell,
    until: null,
    retryAfterSeconds: null,
  });

const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <GestureHandlerRootView>
      <QueryClientProvider client={client}>
        <SpecsScreen />
      </QueryClientProvider>
    </GestureHandlerRootView>,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  mockDataSaver = false;
  // Reset these, not only clear: a test's unused one-off answers must not reach the next test.
  for (const mock of [reactTo, calls.deck, calls.react, calls.undo, mockRouter.push])
    mock.mockReset();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  mockParams = {};
  useNetworkStore.setState({ online: true });
  useDeckStore.setState({ gone: new Set() });
  calls.deck.mockResolvedValue(deckOf([card(1), card(2), card(3), card(4), card(5)]));
  reactTo.mockResolvedValue({ sent: true, result: { reaction_id: 'r', replayed: false } });
});

describe('D1 My Specs', () => {
  it('offers For you and International only; shows the card as the API words it', async () => {
    await open();
    expect(await screen.findByText('Amaka, 26')).toBeOnTheScreen();
    expect(screen.getByTestId('deck.tab.for_you')).toBeOnTheScreen();
    expect(screen.getByTestId('deck.tab.international')).toBeOnTheScreen();
    expect(screen.queryByTestId('deck.tab.nearby')).toBeNull();
    expect(screen.queryByTestId('deck.tab.new')).toBeNull();
    expect(screen.getByTestId('deck.card.distance')).toHaveTextContent('Within 5 km');
    expect(screen.getByTestId('deck.card.verified')).toBeOnTheScreen();
    expect(screen.getByTestId('deck.card.active')).toBeOnTheScreen();
    expect(screen.getByText('Books')).toBeOnTheScreen();
    expect(screen.getByTestId('deck.counter')).toHaveTextContent('3 of 30 today');
    expect(screen.getByTestId('deck.card').props.accessibilityLabel).toBe(
      'Amaka, 26, verified, Within 5 km, active now, card 1 of 5',
    );
  });

  it('the reaction buttons are named for the member; Like moves to the next card', async () => {
    await open();
    await screen.findByText('Amaka, 26');
    expect(screen.getByTestId('deck.react.like').props.accessibilityLabel).toBe('Like Amaka');
    expect(screen.getByTestId('deck.react.pass').props.accessibilityLabel).toBe('Pass Amaka');
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    await waitFor(() => expect(reactTo).toHaveBeenCalledWith(card(1), 'like', 'for_you'));
    expect(await screen.findByText('Bisi, 27')).toBeOnTheScreen();
  });

  it('the card carries Like, Somewhat and Pass as actions: no swipe needed', async () => {
    await open();
    const shown = await screen.findByTestId('deck.card');
    expect(shown.props.accessibilityActions.map((a: { label: string }) => a.label)).toEqual([
      'Like Amaka',
      'Somewhat Amaka',
      'Pass Amaka',
      'View profile',
    ]);
    await act(async () => {
      fireEvent(shown, 'accessibilityAction', { nativeEvent: { actionName: 'somewhat' } });
    });
    await waitFor(() => expect(reactTo).toHaveBeenCalledWith(card(1), 'somewhat', 'for_you'));
  });

  it('a tap or "View profile" opens D4 on the tab the card is in (P-0678)', async () => {
    await open();
    const shown = await screen.findByTestId('deck.card');
    await fireEvent.press(shown);
    expect(mockRouter.push).toHaveBeenLastCalledWith(`/spec/${card(1).user_id}?tab=for_you`);
    await act(async () => {
      fireEvent(shown, 'accessibilityAction', { nativeEvent: { actionName: 'viewProfile' } });
    });
    expect(mockRouter.push).toHaveBeenCalledTimes(2);
  });

  it('a member dealt with from D4 is no longer in the deck', async () => {
    await open();
    await screen.findByText('Amaka, 26');
    await act(async () => useDeckStore.getState().done(card(1).user_id));
    expect(await screen.findByText('Bisi, 27')).toBeOnTheScreen();
    expect(screen.queryByText('Amaka, 26')).toBeNull();
  });

  it('a swipe right likes and a swipe left passes; a nudge does nothing', async () => {
    await open();
    await screen.findByTestId('deck.card');
    const swipe = async (dx: number) =>
      act(async () => {
        fireGestureHandler<PanGestureHandler>(getByGestureTestId('deck.swipe'), [
          { state: State.BEGAN, translationX: 0 },
          { state: State.ACTIVE, translationX: dx / 2 },
          { state: State.END, translationX: dx },
        ]);
      });
    await swipe(40);
    expect(reactTo).not.toHaveBeenCalled();
    await swipe(160);
    await waitFor(() => expect(reactTo).toHaveBeenLastCalledWith(card(1), 'like', 'for_you'));
    await screen.findByText('Bisi, 27');
    await swipe(-160);
    await waitFor(() => expect(reactTo).toHaveBeenLastCalledWith(card(2), 'pass', 'for_you'));
  });

  it('a Pass can be undone in its window: the card comes back', async () => {
    reactTo.mockResolvedValue({
      sent: true,
      result: { reaction_id: 'r', replayed: false, undo_until: soon() },
    });
    calls.undo.mockResolvedValue();
    await open();
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('deck.react.pass'));
    expect(await screen.findByTestId('deck.notice.undo')).toHaveTextContent(/Passed\./);
    await fireEvent.press(screen.getByTestId('deck.notice.undo.undo'));
    await waitFor(() => expect(calls.undo).toHaveBeenCalledWith(card(1).user_id));
    expect(await screen.findByText('Amaka, 26')).toBeOnTheScreen();
  });

  it('a match opens D5 (P-0677)', async () => {
    reactTo.mockResolvedValue({
      sent: true,
      result: {
        reaction_id: 'r',
        replayed: false,
        match: { id: card(5).user_id, kind: 'match', intro_session_id: null },
      },
    });
    await open();
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith(`/match/${card(5).user_id}`));
  });

  it('a next page that failed is asked for again with the next reaction', async () => {
    calls.deck
      .mockResolvedValueOnce(deckOf([card(1), card(2)], { next_cursor: 'c2' }))
      .mockRejectedValueOnce(problem('dependency_unavailable', 503))
      .mockResolvedValueOnce(deckOf([card(3)], { next_cursor: null }));
    await open();
    await screen.findByText('Amaka, 26');
    await waitFor(() => expect(calls.deck).toHaveBeenCalledTimes(2));
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    await waitFor(() => expect(calls.deck).toHaveBeenCalledTimes(3));
    expect(calls.deck).toHaveBeenLastCalledWith('for_you', 'c2');
  });

  it('with no card left and the next page failed: the error with Try again, not ES1', async () => {
    calls.deck
      .mockResolvedValueOnce(deckOf([card(1)], { next_cursor: 'c2' }))
      .mockRejectedValueOnce(problem('dependency_unavailable', 503))
      .mockRejectedValueOnce(problem('dependency_unavailable', 503))
      .mockResolvedValueOnce(deckOf([card(2)], { next_cursor: null }));
    await open();
    await screen.findByText('Amaka, 26');
    await waitFor(() => expect(calls.deck).toHaveBeenCalledTimes(2));
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    expect(await screen.findByTestId('deck.pageFailed')).toBeOnTheScreen();
    expect(screen.queryByTestId('deck.empty')).toBeNull();
    await fireEvent.press(screen.getByTestId('deck.pageRetry'));
    expect(await screen.findByText('Bisi, 27')).toBeOnTheScreen();
  });

  it('offline: kept and said so; if it cannot be kept, said so too', async () => {
    useNetworkStore.setState({ online: false });
    reactTo.mockResolvedValueOnce({ sent: false, queued: true });
    await open();
    expect(await screen.findByTestId('deck.offline')).toBeOnTheScreen();
    // The note shows before the deck arrives: wait for the card.
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    expect(await screen.findByTestId('deck.notice.queued')).toBeOnTheScreen();
    reactTo.mockResolvedValueOnce({ sent: false, queued: false });
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    expect(await screen.findByTestId('deck.failure')).toBeOnTheScreen();
  });

  it('at the daily cap with no upsell named, AS6 shows no upsell button', async () => {
    reactTo.mockRejectedValueOnce(problem('quota_exhausted', 402));
    await open();
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    expect(await screen.findByTestId('deck.capped')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: /Upgrade|Verify/ })).toBeNull();
  });

  it.each([
    ['gone (404)', problem('not_found', 404)],
    ['blocked (403)', problem('blocked', 403)],
  ])(
    'a person %s leaves the deck with the reason, so it is not stuck (P-1013 M14)',
    async (_name, error) => {
      reactTo.mockRejectedValueOnce(error);
      await open();
      await screen.findByText('Amaka, 26');
      await fireEvent.press(screen.getByTestId('deck.react.like'));
      expect(await screen.findByText('Bisi, 27')).toBeOnTheScreen();
      expect(screen.queryByText('Amaka, 26')).toBeNull();
    },
  );

  it('an entitlement refusal keeps the card: the member must act on it (P-1013 M14)', async () => {
    reactTo.mockRejectedValueOnce(problem('entitlement', 403));
    await open();
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    await waitFor(() => expect(reactTo).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Amaka, 26')).toBeOnTheScreen();
  });

  it('the deck read at the cap shows AS6', async () => {
    calls.deck.mockRejectedValue(problem('quota_exhausted', 402));
    await open();
    expect(await screen.findByTestId('deck.capped')).toBeOnTheScreen();
  });

  it('International below Gold says so, with no upsell button; switching tabs reads that deck', async () => {
    calls.deck.mockImplementation(async (tab) => {
      if (tab === 'international') throw problem('entitlement', 403);
      return deckOf([card(1)]);
    });
    await open();
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('deck.tab.international'));
    expect(await screen.findByText('International is part of Gold.')).toBeOnTheScreen();
    expect(calls.deck).toHaveBeenCalledWith('international');
  });

  it('opened from GD6 (tab=international), it reads the international deck first (P-0915)', async () => {
    mockParams = { tab: 'international' };
    await open();
    await screen.findByText('Amaka, 26');
    expect(calls.deck).toHaveBeenCalledWith('international');
    expect(calls.deck).not.toHaveBeenCalledWith('for_you');
    expect(mockRouter.setParams).toHaveBeenCalledWith({ tab: undefined });
  });

  it('already open on For you, a later tab=international from GD6 still moves it (P-0915)', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <GestureHandlerRootView>
        <QueryClientProvider client={client}>
          <SpecsScreen />
        </QueryClientProvider>
      </GestureHandlerRootView>
    );
    await render(tree());
    await screen.findByText('Amaka, 26');
    expect(calls.deck).not.toHaveBeenCalledWith('international');
    expect(mockRouter.setParams).not.toHaveBeenCalled();
    mockParams = { tab: 'international' };
    await screen.rerender(tree());
    await waitFor(() => expect(calls.deck).toHaveBeenCalledWith('international'));
    expect(mockRouter.setParams).toHaveBeenCalledWith({ tab: undefined });
  });

  it('another failure says so and can be tried again', async () => {
    calls.deck.mockRejectedValueOnce(problem('dependency_unavailable', 503));
    await open();
    expect(await screen.findByTestId('deck.error')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('deck.retry'));
    expect(await screen.findByText('Amaka, 26')).toBeOnTheScreen();
  });

  it('P-1167: opened offline with nothing loaded, the deck says so instead of an endless skeleton', async () => {
    onlineManager.setOnline(false);
    useNetworkStore.setState({ online: false });
    try {
      await open();
      expect(await screen.findByTestId('deck.error')).toHaveTextContent(
        "You're offline. Check your connection and try again.",
      );
      expect(screen.queryByTestId('deck.loading')).toBeNull();
      expect(calls.deck).not.toHaveBeenCalled();
      // Back online, the waiting read goes and the deck shows with no tap.
      await act(async () => {
        onlineManager.setOnline(true);
        useNetworkStore.setState({ online: true });
      });
      expect(await screen.findByText('Amaka, 26')).toBeOnTheScreen();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('the empty deck names its reason and the filters', async () => {
    calls.deck.mockResolvedValue(
      deckOf([], {
        empty: {
          reason: 'no_candidates',
          filters: { max_distance_km: 25, age_min: 24, age_max: 35 },
        },
      }),
    );
    await open();
    expect(await screen.findByText('No one matches your filters right now.')).toBeOnTheScreen();
    expect(screen.getByTestId('deck.empty.filters')).toHaveTextContent('Up to 25 km, ages 24–35.');
  });

  it('seen everyone today', async () => {
    calls.deck.mockResolvedValue(
      deckOf([], {
        empty: {
          reason: 'seen_all_today',
          filters: { max_distance_km: 25, age_min: 24, age_max: 35 },
        },
      }),
    );
    await open();
    expect(
      await screen.findByText("You've seen everyone for today. Come back tomorrow."),
    ).toBeOnTheScreen();
  });

  it('the scarcity card: real counts, one spec, one person, the city by name (P-0717, GAP-MOD07-43)', async () => {
    calls.deck.mockResolvedValue(
      deckOf([], {
        scarcity: {
          specs_left: 1,
          joined_this_week: 1,
          city_id: 1,
          city_name: 'Lagos',
          suggested_distance_km: 25,
        },
      }),
    );
    await open();
    expect(await screen.findByText('1 spec left near you today')).toBeOnTheScreen();
    expect(screen.getByText('1 person joined Lagos this week')).toBeOnTheScreen();
    // Widening opens D1·F pre-set to the suggestion (P-0732, GAP-MOD07-44); never applied silently.
    await fireEvent.press(screen.getByTestId('deck.scarcity.widen'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/filters',
      params: { distance: '25' },
    });
  });

  it('at the daily cap, AS6 leads to who liked you (D7)', async () => {
    calls.deck.mockRejectedValue(problem('quota_exhausted', 402));
    await open();
    await fireEvent.press(await screen.findByTestId('deck.capped.likes'));
    expect(mockRouter.push).toHaveBeenCalledWith('/likes');
    expect(screen.queryByText(/Black Badge|Go Premium/)).toBeNull();
  });

  it("at the daily cap, the refusal's upsell opens D15 with its plan; B0's shows none (P-1436)", async () => {
    calls.deck.mockRejectedValue(problem('quota_exhausted', 402, 'D15?plan=premium'));
    await open();
    await fireEvent.press(await screen.findByTestId('deck.capped.upsell'));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/plans?plan=premium');
    expect(screen.getByTestId('deck.capped.upsell')).toHaveTextContent('Get Premium');
  });

  it('at the daily cap below the Black Badge (upsell B0), no button until B0 exists (P-1436)', async () => {
    calls.deck.mockRejectedValue(problem('quota_exhausted', 402, 'B0'));
    await open();
    expect(await screen.findByTestId('deck.capped')).toBeOnTheScreen();
    expect(screen.queryByTestId('deck.capped.upsell')).toBeNull();
  });

  it('International before a second market is opening soon', async () => {
    calls.deck.mockResolvedValue(
      deckOf([], { tab: 'international', opening_soon: { waitlist_count: 40 } }),
    );
    await open();
    expect(await screen.findByText('40 people are waiting for it.')).toBeOnTheScreen();
  });

  it('the next page is read before the last cards', async () => {
    calls.deck
      .mockResolvedValueOnce(deckOf([card(1), card(2)], { next_cursor: 'c2' }))
      .mockResolvedValueOnce(deckOf([card(3)], { next_cursor: null }));
    await open();
    await screen.findByText('Amaka, 26');
    await waitFor(() => expect(calls.deck).toHaveBeenLastCalledWith('for_you', 'c2'));
    await waitFor(() =>
      expect(screen.getByTestId('deck.card').props.accessibilityLabel).toMatch(/card 1 of 3$/),
    );
  });

  it('with no daily cap there is no counter; the menu button opens the menu', async () => {
    calls.deck.mockResolvedValue(deckOf([card(1)], { quota: { used: 0, limit: null } }));
    const show = jest.fn();
    useMenuStore.setState({ show } as never);
    await open();
    await screen.findByText('Amaka, 26');
    expect(screen.queryByTestId('deck.counter')).toBeNull();
    // P-1076: at the largest text size the header's controls wrap to a second line.
    expect(screen.getByTestId('specs.header').props.className).toContain('flex-wrap');
    await fireEvent.press(screen.getByTestId('specs.menu'));
    expect(show).toHaveBeenCalled();
  });

  it('loads with a skeleton', async () => {
    calls.deck.mockReturnValue(new Promise<Deck>(() => {}));
    await open();
    expect(screen.getByTestId('deck.loading')).toBeOnTheScreen();
  });

  it('P-1186: data saver on, nothing is fetched ahead; the card still shows its own photo', async () => {
    mockDataSaver = true;
    const sized = (n: number) =>
      card(n, {
        photo_url: `https://m.test/${n}.webp`,
        photo_variants: { avatar: null, card: `https://m.test/${n}-card.webp`, full: null },
      });
    calls.deck.mockResolvedValue(deckOf([sized(1), sized(2), sized(3)]));
    await open();
    await screen.findByText('Amaka, 26');
    expect(screen.getByTestId('deck.card.photo').props.source).toEqual([
      { uri: 'https://m.test/1-card.webp' },
    ]);
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    await screen.findByText(/, 2[0-9]$/);
    expect(mockPrefetch).not.toHaveBeenCalled();
  });

  it("fetches the next two cards' card-size photos ahead, and moves on after a swipe (P-1104)", async () => {
    const sized = (n: number) =>
      card(n, {
        photo_url: `https://m.test/${n}.webp`,
        photo_variants: { avatar: null, card: `https://m.test/${n}-card.webp`, full: null },
      });
    calls.deck.mockResolvedValue(deckOf([sized(1), sized(2), sized(3), sized(4), sized(5)]));
    await open();
    await screen.findByText('Amaka, 26');
    await waitFor(() =>
      expect(mockPrefetch).toHaveBeenLastCalledWith([
        'https://m.test/2-card.webp',
        'https://m.test/3-card.webp',
      ]),
    );
    expect(screen.getByTestId('deck.card.photo').props.source).toEqual([
      { uri: 'https://m.test/1-card.webp' },
    ]);
    await fireEvent.press(screen.getByTestId('deck.react.like'));
    await waitFor(() =>
      expect(mockPrefetch).toHaveBeenLastCalledWith([
        'https://m.test/3-card.webp',
        'https://m.test/4-card.webp',
      ]),
    );
  });

  // P-1249 (TRX-1023): the reaction bar always ends above the tab bar. The room is the deck
  // body's height between its top and the tab bar's top, from the iPhone 16e device run (body top
  // 194 pt, tab bar top 755 pt); the iPhone SE has a 20 pt status bar and no home indicator
  // (body top 167 pt, tab bar top 618 pt). Before P-1249 the bar ended 57 pt under the 16e's tab
  // bar: a 3:4 photo of 477 pt whatever the room.
  const BAR = 50;
  const INFO = 80;
  describe.each([
    { device: 'iPhone SE (375 x 667)', room: 451, width: 343 },
    { device: 'iPhone 16e (390 x 844)', room: 561, width: 358 },
  ])('P-1249: on an $device', ({ room, width }) => {
    it('the card, the gap and the reaction bar fit in the room above the tab bar', async () => {
      await open();
      await screen.findByText('Amaka, 26');
      const layout = (id: string, w: number, h: number) =>
        fireEvent(screen.getByTestId(id), 'layout', {
          nativeEvent: { layout: { x: 0, y: 0, width: w, height: h } },
        });
      await layout('deck.room', width, room);
      await layout('deck.reactions', width, BAR);
      await layout('deck.card', width, 0);
      await layout('deck.card.info', width - 2, INFO);
      const photo = StyleSheet.flatten(screen.getByTestId('deck.card.photoBox').props.style)
        ?.height as number;
      expect(photo).toBeGreaterThanOrEqual(MIN_CARD_PHOTO);
      // Photo, the card's border, the name rows, the bar's 12 pt margin and the bar.
      expect(photo + 2 + INFO + 12 + BAR).toBeLessThanOrEqual(room);
      expect(screen.getByTestId('deck.react.pass')).toBeOnTheScreen();
    });
  });

  it('P-1249: a tall screen keeps the 3:4 photo; the photo never shrinks below its least', () => {
    expect(cardPhotoHeight({ width: 300, maxHeight: 1000, infoHeight: 80 })).toBe(400);
    expect(cardPhotoHeight({ width: 300, maxHeight: 300, infoHeight: 80 })).toBe(220);
    expect(cardPhotoHeight({ width: 300, maxHeight: 150, infoHeight: 80 })).toBe(MIN_CARD_PHOTO);
  });

  // The largest text sizes (reviewer, #1200): an iPhone SE at accessibility XXXL wrapped the
  // header and grew the name rows past the least photo, and the bar went under the tab bar again,
  // its labels cut to "Pas" and "So". The bar now sits outside the card's clipping box, and the
  // buttons stack one per row from LARGE_TEXT_SCALE.
  it('P-1249: the bar is never inside the card box, which clips; at large text the buttons stack', async () => {
    const window = Dimensions.get('window');
    const screenSize = Dimensions.get('screen');
    const scale = (fontScale: number) =>
      act(() =>
        Dimensions.set({
          window: { ...window, fontScale },
          screen: { ...screenSize, fontScale },
        }),
      );
    // The test renderer's screen says 2: the ordinary size first.
    await scale(1);
    await open();
    await screen.findByText('Amaka, 26');
    const box = screen.getByTestId('deck.cardBox');
    expect(box.props.className ?? '').toContain('overflow-hidden');
    expect(screen.getByTestId('deck.reactions')).toBeOnTheScreen();
    expect(within(box).queryByTestId('deck.reactions')).toBeNull();
    expect(screen.getByTestId('deck.reactions').props.className).toContain('flex-row');
    try {
      await scale(LARGE_TEXT_SCALE);
      expect(screen.getByTestId('deck.reactions').props.className).not.toContain('flex-row');
      expect(screen.getByTestId('deck.react.pass')).toBeOnTheScreen();
    } finally {
      await act(() => Dimensions.set({ window, screen: screenSize }));
    }
  });

  // P-1250 (TRX-1024): after the last card, D1 said "No one matches your filters right now."
  // with no filters (the page held had cards, so no `empty`), where the truth is "seen everyone
  // today". The deck is now read once more and ES1 is the server's.
  const SEEN_ALL = deckOf([], {
    empty: {
      reason: 'seen_all_today',
      filters: { max_distance_km: 25, age_min: 24, age_max: 35 },
    },
  });
  const passed = () =>
    reactTo.mockResolvedValue({
      sent: true,
      result: { reaction_id: 'r', replayed: false, undo_until: soon() },
    });

  it('P-1250: the last card passed with no page after it: the deck is read again, ES1 is the server’s', async () => {
    passed();
    calls.deck.mockResolvedValueOnce(deckOf([card(1)])).mockResolvedValue(SEEN_ALL);
    await open();
    await screen.findByText('Amaka, 26');
    const reads = calls.deck.mock.calls.length;
    await fireEvent.press(screen.getByTestId('deck.react.pass'));
    expect(
      await screen.findByText("You've seen everyone for today. Come back tomorrow."),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('deck.empty.filters')).toBeOnTheScreen();
    expect(screen.queryByText('No one matches your filters right now.')).toBeNull();
    // Once: no loop of reads on an empty deck.
    expect(calls.deck.mock.calls.length).toBe(reads + 1);
  });

  it('P-1250: Undo after that read brings the card back from the server', async () => {
    passed();
    calls.undo.mockResolvedValue();
    calls.deck.mockResolvedValueOnce(deckOf([card(1)])).mockResolvedValueOnce(SEEN_ALL);
    await open();
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('deck.react.pass'));
    await screen.findByText("You've seen everyone for today. Come back tomorrow.");
    calls.deck.mockResolvedValue(deckOf([card(1)]));
    await fireEvent.press(screen.getByTestId('deck.notice.undo.undo'));
    await waitFor(() => expect(calls.undo).toHaveBeenCalledWith(card(1).user_id));
    expect(await screen.findByText('Amaka, 26')).toBeOnTheScreen();
  });

  it('P-1250: a page read back with only cards the screen hides is read once, not in a loop', async () => {
    // A member dealt with from D4 stays hidden; the server may still hand the card back. Each
    // read is a new page (its quota moves), as on a live server.
    let used = 3;
    calls.deck.mockImplementation(async () =>
      deckOf([card(1)], { quota: { used: (used += 1), limit: 30 } }),
    );
    await open();
    await screen.findByText('Amaka, 26');
    const reads = calls.deck.mock.calls.length;
    await act(async () => useDeckStore.getState().done(card(1).user_id));
    await waitFor(() => expect(calls.deck.mock.calls.length).toBe(reads + 1));
    // Let any further reads happen if the guard were per page: none may.
    for (let i = 0; i < 5; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(calls.deck.mock.calls.length).toBe(reads + 1);
  });
});

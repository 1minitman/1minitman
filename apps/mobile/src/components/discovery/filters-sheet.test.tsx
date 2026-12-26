import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import Filters from '@/app/filters';
import { filterCalls, type LiveCount, type Preferences } from '@/lib/filters';
import { useNetworkStore } from '@/lib/network';
import { profileCalls } from '@/lib/profile';

// D1·F (P-0732) with mocked calls; the debounced count has its own test, so here it is set.
const mockRouter = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
let mockParams: Record<string, string | undefined> = {};
let mockLive: LiveCount = { state: 'idle' };
const mockLiveDrafts: unknown[] = [];
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  Stack: { Screen: () => null },
}));
jest.mock('@/lib/haptics', () => ({ useHaptic: () => () => undefined }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/filters', () => ({
  ...jest.requireActual('@/lib/filters'),
  filterCalls: { read: jest.fn(), save: jest.fn(), count: jest.fn() },
  useLiveCount: (draft: unknown) => {
    mockLiveDrafts.push(draft);
    return mockLive;
  },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));

const calls = jest.mocked(filterCalls);
const entitlements = jest.mocked(profileCalls.entitlements);
const PREFS: Preferences = {
  show_me: 'women',
  age_min: 24,
  age_max: 34,
  max_distance_km: 25,
  intentions: ['long_term'],
  verified_only: false,
  active_this_week: false,
  include_international: false,
  open_to_long_distance: true,
  open_to_relocating: false,
  open_when_travelling: false,
  options: { smoking: ['never'] },
  dealbreakers: ['smoking'],
  languages: ['en', 'yo'],
};

const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <Filters />
    </QueryClientProvider>,
  );
  await screen.findByTestId('filters.save');
};
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));
const lastDraft = () => mockLiveDrafts[mockLiveDrafts.length - 1] as Preferences;

beforeEach(() => {
  jest.clearAllMocks();
  calls.read.mockReset();
  calls.save.mockReset();
  entitlements.mockReset();
  mockLiveDrafts.length = 0;
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  mockParams = {};
  mockLive = { state: 'counted', answer: { count: 25, more: false, few: false } };
  calls.read.mockResolvedValue(PREFS);
  entitlements.mockResolvedValue({ entitlements: {} } as never);
});

test('the saved preferences, edited; Save sends the whole document, untouched fields kept', async () => {
  calls.save.mockImplementation(async (sent) => sent);
  await show();
  expect(screen.getByTestId('filters.distance')).toHaveTextContent('25 km');
  await press('filters.distance.more');
  await press('filters.ageMax.less');
  // P-1075: an unselected chip is outlined in border-strong (3:1 or more), not border.
  expect(screen.getByTestId('filters.showMe.men').props.className).toContain(
    'border-border-strong',
  );
  await press('filters.showMe.both');
  await press('filters.intention.friends');
  await press('filters.save');
  expect(calls.save).toHaveBeenCalledWith({
    ...PREFS,
    max_distance_km: 30,
    age_max: 33,
    show_me: 'both',
    intentions: ['long_term', 'friends'],
  });
  expect(mockRouter.back).toHaveBeenCalled();
});

test('the live count is worded as approximate, and says when it is out of date', async () => {
  await show();
  expect(screen.getByTestId('filters.count')).toHaveTextContent('About 25 specs match');
  expect(lastDraft()).toEqual(PREFS);
  mockLive = { state: 'counted', answer: { count: 0, more: false, few: true } };
  await press('filters.distance.less');
  expect(screen.getByTestId('filters.count')).toHaveTextContent('Fewer than 5 specs match');
  mockLive = { state: 'stale', last: { count: 999, more: true, few: false } };
  await press('filters.distance.less');
  expect(screen.getByTestId('filters.count')).toHaveTextContent('999+ specs match');
  expect(screen.getByTestId('filters.count.stale')).toBeOnTheScreen();
});

// P-1013 (TRX-789) M9: a first count that failed says so, never "Counting…" for ever.
test('no number and the count failed: says it could not count, not "Counting…"', async () => {
  mockLive = { state: 'stale', last: null };
  await show();
  expect(screen.getByTestId('filters.count')).toHaveTextContent(
    "We couldn't count your pool right now.",
  );
  expect(screen.queryByTestId('filters.count.stale')).toBeNull();
  mockLive = { state: 'counting', last: null };
  await press('filters.distance.less');
  expect(screen.getByTestId('filters.count')).toHaveTextContent('Counting…');
});

test('a draft with deal-breakers says it is counted before them', async () => {
  mockLive = {
    state: 'counted',
    answer: { count: 10, more: false, few: false, dealbreakers_applied: false },
  };
  await show();
  expect(screen.getByTestId('filters.count.dealbreakers')).toHaveTextContent(
    'Counted before your deal-breakers.',
  );
});

test('an invalid range or no intention: Save is off and it says why', async () => {
  await show();
  for (let n = 0; n < 11; n += 1) await press('filters.ageMin.more');
  expect(screen.getByTestId('filters.problem')).toHaveTextContent(/at most "Age to"/);
  expect(screen.getByTestId('filters.save').props.accessibilityState?.disabled).toBe(true);
  await press('filters.reset');
  await press('filters.intention.long_term');
  expect(screen.getByTestId('filters.problem')).toHaveTextContent(/at least one/);
});

test('Reset goes back to what is saved', async () => {
  await show();
  await press('filters.distance.more');
  expect(screen.getByTestId('filters.distance')).toHaveTextContent('30 km');
  await press('filters.reset');
  expect(screen.getByTestId('filters.distance')).toHaveTextContent('25 km');
});

test('from the scarcity card: the suggested distance is set, not saved', async () => {
  mockParams = { distance: '40' };
  await show();
  expect(screen.getByTestId('filters.distance')).toHaveTextContent('40 km');
  expect(calls.save).not.toHaveBeenCalled();
});

test('International is locked without Gold, with no price; with it, it can be turned on', async () => {
  await show();
  expect(screen.getByTestId('filters.international').props.disabled).toBe(true);
  expect(screen.getByTestId('filters.international.note')).toHaveTextContent('Needs Gold');
  await screen.unmount();
  entitlements.mockResolvedValue({ entitlements: { 'discovery.international': true } } as never);
  await show();
  await screen.findByText('International');
  await act(async () => undefined);
  expect(screen.queryByTestId('filters.international.note')).toBeNull();
  expect(screen.getByTestId('filters.international').props.disabled).toBe(false);
});

test('offline: Save is off and says why', async () => {
  useNetworkStore.setState({ online: false });
  await show();
  expect(screen.getByTestId('filters.offline')).toBeOnTheScreen();
  expect(screen.getByTestId('filters.save').props.accessibilityState?.disabled).toBe(true);
});

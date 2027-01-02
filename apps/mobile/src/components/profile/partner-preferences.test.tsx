import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import PartnerPreferences from '@/app/upgrade/preferences';
import { useConfigStore } from '@/lib/config';
import { filterCalls, type Preferences } from '@/lib/filters';
import { useNetworkStore } from '@/lib/network';
import { profileCalls } from '@/lib/profile';
import { upgradeCalls } from '@/lib/upgrade';

// P3 (P-0778) with mocked calls. Synthetic data only.
const mockRouter = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
let mockParams: { flow?: string } = {};
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
}));
jest.mock('@/lib/upgrade', () => ({
  ...jest.requireActual('@/lib/upgrade'),
  upgradeCalls: { view: jest.fn() },
}));
jest.mock('@/lib/haptics', () => ({ useHaptic: () => () => undefined }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/filters', () => ({
  ...jest.requireActual('@/lib/filters'),
  filterCalls: {
    read: jest.fn(),
    save: jest.fn(),
    count: jest.fn(),
    savedCount: jest.fn(),
    languages: jest.fn(),
    preferenceSets: jest.fn(),
    setOptions: jest.fn(),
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
  verified_only: true,
  active_this_week: false,
  include_international: false,
  open_to_long_distance: true,
  open_to_relocating: false,
  open_when_travelling: false,
  options: { smoking: ['never'] },
  dealbreakers: ['smoking'],
  languages: ['en'],
};
const lang = (code: string, native: string) => ({
  code,
  name_key: `lang.${code}`,
  native_name: native,
  aliases: [],
  is_app_locale: false,
});

const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <PartnerPreferences />
    </QueryClientProvider>,
  );
  await screen.findByTestId('p3.save');
};
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));

beforeEach(() => {
  jest.clearAllMocks();
  for (const fn of Object.values(calls)) fn.mockReset();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  calls.read.mockResolvedValue(PREFS);
  calls.savedCount.mockResolvedValue({ count: 40, more: false, few: false });
  calls.languages.mockResolvedValue([lang('en', 'English'), lang('yo', 'Yorùbá')]);
  calls.preferenceSets.mockResolvedValue([]);
  entitlements.mockResolvedValue({ entitlements: {} } as never);
  mockParams = {};
});

test('the meter is approximate; ranges and languages edit; Save keeps every other field', async () => {
  calls.save.mockImplementation(async (sent) => sent);
  await show();
  expect(await screen.findByTestId('p3.meter.count')).toHaveTextContent('About 40 specs match');
  expect(screen.queryByTestId('p3.meter.relax')).toBeNull();
  expect(screen.getByTestId('p3.save').props.accessibilityState?.disabled).toBe(true);
  await press('p3.ageMin.more');
  await press('p3.distance.less');
  await press((await screen.findByTestId('p3.language.yo')).props.testID);
  expect(screen.getByTestId('p3.meter.unsaved')).toBeOnTheScreen();
  await press('p3.save');
  expect(calls.save).toHaveBeenCalledWith({
    ...PREFS,
    age_min: 25,
    max_distance_km: 20,
    languages: ['en', 'yo'],
  });
  expect(screen.getByTestId('p3.savedNote')).toHaveTextContent('Preferences saved');
  await waitFor(() => expect(calls.savedCount).toHaveBeenCalledTimes(2));
});

test('a small pool suggests relaxing a filter (few, under 10)', async () => {
  calls.savedCount.mockResolvedValue({ count: 0, more: false, few: true });
  await show();
  expect(await screen.findByTestId('p3.meter.count')).toHaveTextContent('Fewer than 5 specs match');
  expect(screen.getByTestId('p3.meter.relax')).toHaveTextContent(/relaxing a filter/);
});

describe('the relax line from preferences.pool_low_threshold (P-1408, GAP-MOD04-05)', () => {
  afterEach(() => useConfigStore.setState({ config: null }));

  test('follows the key: "About 40" is under a threshold of 50', async () => {
    useConfigStore.setState({
      config: { config: { 'preferences.pool_low_threshold': 50 } } as never,
    });
    await show();
    expect(await screen.findByTestId('p3.meter.count')).toHaveTextContent('About 40 specs match');
    expect(screen.getByTestId('p3.meter.relax')).toBeOnTheScreen();
  });

  test('an invalid value (0) reads as 10: "About 40" suggests nothing', async () => {
    useConfigStore.setState({
      config: { config: { 'preferences.pool_low_threshold': 0 } } as never,
    });
    await show();
    expect(await screen.findByTestId('p3.meter.count')).toHaveTextContent('About 40 specs match');
    expect(screen.queryByTestId('p3.meter.relax')).toBeNull();
  });
});

test('an invalid range turns Save off and says why; offline, Save is off', async () => {
  await show();
  for (let n = 0; n < 11; n += 1) await press('p3.ageMin.more');
  expect(screen.getByTestId('p3.problem')).toHaveTextContent(/at most "Age to"/);
  expect(screen.getByTestId('p3.save').props.accessibilityState?.disabled).toBe(true);
  await screen.unmount();
  useNetworkStore.setState({ online: false });
  await show();
  await press('p3.distance.more');
  expect(screen.getByTestId('p3.offline')).toBeOnTheScreen();
  expect(screen.getByTestId('p3.save').props.accessibilityState?.disabled).toBe(true);
});

test('a refused save says why and keeps the changes; a failed meter says so', async () => {
  calls.savedCount.mockRejectedValue(new Error('down'));
  calls.save.mockRejectedValue(new Error('refused'));
  await show();
  expect(await screen.findByTestId('p3.meter.error')).toBeOnTheScreen();
  await press('p3.distance.more');
  await press('p3.save');
  expect(screen.getByTestId('p3.error')).toBeOnTheScreen();
  expect(screen.getByTestId('p3.distance')).toHaveTextContent('30 km');
});

describe('sections: open to and deal-breakers (P-0780)', () => {
  const SET = (key: string, over: Record<string, unknown> = {}) => ({
    key,
    label_key: `set.${key}`,
    question_key: null,
    multi_select: false,
    max_select: null,
    can_be_dealbreaker: true,
    premium_only: false,
    ...over,
  });
  const OPTION = (key: string, sort: number, prefer = false) => ({
    id: sort,
    key,
    label_key: `opt.${key}`,
    sort,
    is_prefer_not_to_say: prefer,
  });
  beforeEach(() => {
    calls.read.mockResolvedValue({ ...PREFS, options: {}, dealbreakers: [] });
    calls.preferenceSets.mockResolvedValue([
      SET('drinking'),
      SET('income', { premium_only: true }) as never,
    ]);
    calls.setOptions.mockResolvedValue([
      OPTION('never', 1),
      OPTION('socially', 2),
      OPTION('prefer_not_to_say', 3, true),
    ]);
    calls.save.mockImplementation(async (sent) => sent);
  });

  test('without Premium: open to is saved; the deal-breaker is locked; premium-only sections are hidden', async () => {
    await show();
    await press((await screen.findByTestId('p3.option.drinking.socially')).props.testID);
    // "Prefer not to say" is not a preference to be open to.
    expect(screen.queryByTestId('p3.option.drinking.prefer_not_to_say')).toBeNull();
    expect(screen.queryByTestId('p3.set.income')).toBeNull();
    expect(screen.getByTestId('p3.dealbreaker.drinking.note')).toHaveTextContent('Needs Premium');
    expect(screen.getByTestId('p3.dealbreaker.drinking').props.disabled).toBe(true);
    await press('p3.save');
    expect(calls.save.mock.calls[0]?.[0]).toMatchObject({
      options: { drinking: ['socially'] },
      dealbreakers: [],
    });
  });

  test('with Premium: the deal-breaker needs an option first, then is saved; premium-only sections show', async () => {
    entitlements.mockResolvedValue({
      entitlements: { 'profile.premium_sections': true },
    } as never);
    await show();
    expect(await screen.findByTestId('p3.set.income')).toBeOnTheScreen();
    await waitFor(() =>
      expect(screen.getByTestId('p3.dealbreaker.drinking.note')).toHaveTextContent(
        'Only show people who match this.',
      ),
    );
    expect(screen.getByTestId('p3.dealbreaker.drinking').props.disabled).toBe(true);
    // The set's options load on their own query (P-0824): wait for the option, not only its set.
    await press((await screen.findByTestId('p3.option.drinking.never')).props.testID);
    expect(screen.getByTestId('p3.dealbreaker.drinking').props.disabled).toBe(false);
    await act(async () => {
      fireEvent(screen.getByTestId('p3.dealbreaker.drinking'), 'valueChange', true);
    });
    await press('p3.save');
    expect(calls.save.mock.calls[0]?.[0]).toMatchObject({
      options: { drinking: ['never'] },
      dealbreakers: ['drinking'],
    });
  });
});

test('languages: at most 34 (pull request 750 review)', async () => {
  const many = Array.from({ length: 35 }, (_, n) => lang(`l${n}`, `Language ${n}`));
  calls.languages.mockResolvedValue(many);
  calls.read.mockResolvedValue({ ...PREFS, languages: many.slice(0, 34).map((l) => l.code) });
  await show();
  const last = await screen.findByTestId('p3.language.l34');
  expect(last.props.accessibilityState).toMatchObject({ checked: false, disabled: true });
  await press('p3.language.l0');
  expect(screen.getByTestId('p3.language.l34').props.accessibilityState).toMatchObject({
    disabled: false,
  });
});

describe('in the Premium flow (P-1435)', () => {
  const STEPS = {
    held: false,
    steps: [
      { step: 'lifestyle', done: true },
      { step: 'career', done: true },
      { step: 'preferences', done: false },
      { step: 'media', done: false },
      { step: 'pay', done: false },
    ],
  } as never;

  beforeEach(() => {
    mockParams = { flow: 'premium' };
    entitlements.mockResolvedValue({ plan: 'free', entitlements: {} } as never);
    jest.mocked(upgradeCalls.view).mockResolvedValue(STEPS);
  });

  test('Continue after a save goes on to the next step not done', async () => {
    calls.save.mockImplementation(async (sent) => sent);
    await show();
    await waitFor(() => expect(screen.getByTestId('p3.save')).toHaveTextContent('Continue'));
    await press('p3.ageMin.more');
    await press('p3.save');
    expect(calls.save).toHaveBeenCalled();
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith('/upgrade/media?plan=premium&flow=premium'),
    );
  });

  test('unchanged, Continue goes on without saving', async () => {
    await show();
    await waitFor(() => expect(screen.getByTestId('p3.save')).toBeEnabled());
    await press('p3.save');
    expect(calls.save).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith('/upgrade/media?plan=premium&flow=premium'),
    );
  });
});

describe('the Premium upsell on P3 (P-1436)', () => {
  test('outside the flow, a verified member without premium sections gets "Get Premium"', async () => {
    entitlements.mockResolvedValue({ plan: 'free', is_verified: true, entitlements: {} } as never);
    await show();
    await act(async () => fireEvent.press(await screen.findByTestId('p3.upsell')));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/plans?plan=premium');
  });

  test('below the Black Badge, none; in the Premium flow, none', async () => {
    entitlements.mockResolvedValue({ plan: 'free', is_verified: false, entitlements: {} } as never);
    await show();
    await waitFor(() => expect(entitlements).toHaveBeenCalled());
    expect(screen.queryByTestId('p3.upsell')).toBeNull();
  });

  test('in the Premium flow, the flow is the way to Premium: no upsell', async () => {
    mockParams = { flow: 'premium' };
    entitlements.mockResolvedValue({ plan: 'free', is_verified: true, entitlements: {} } as never);
    jest.mocked(upgradeCalls.view).mockResolvedValue({
      held: false,
      steps: [
        { step: 'preferences', done: false },
        { step: 'pay', done: false },
      ],
    } as never);
    await show();
    await waitFor(() => expect(screen.getByTestId('p3.save')).toHaveTextContent('Continue'));
    expect(screen.queryByTestId('p3.upsell')).toBeNull();
  });
});

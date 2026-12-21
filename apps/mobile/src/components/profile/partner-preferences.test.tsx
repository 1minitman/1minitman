import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import PartnerPreferences from '@/app/upgrade/preferences';
import { filterCalls, type Preferences } from '@/lib/filters';
import { useNetworkStore } from '@/lib/network';

// P3 (P-0778) with mocked calls. Synthetic data only.
const mockRouter = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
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
  },
}));

const calls = jest.mocked(filterCalls);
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

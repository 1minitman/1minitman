import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import Report from '@/app/report/[userId]';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { reportCalls } from '@/lib/safety';

// H3's wait while a screenshot is still being checked (P-0749), with fake timers for the whole
// file. Synthetic ids.
jest.useFakeTimers();
const USER = '0190f0f0-0000-7000-8000-0000000000b1';
jest.mock('expo-router', () => ({
  useRouter: () => ({ back: jest.fn(), replace: jest.fn(), push: jest.fn() }),
  useLocalSearchParams: () => ({ userId: USER, context: 'spec_profile', name: 'Tunde' }),
}));
jest.mock('@/lib/haptics', () => ({ useHaptic: () => () => undefined }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/use-media-upload', () => ({
  useMediaUpload: (onDone: (asset: { media_id: string }) => void) => ({
    state: null,
    busy: false,
    start: async () => onDone({ media_id: '0190f0f0-0000-7000-8000-00000000e001' }),
  }),
}));
jest.mock('@/lib/safety', () => ({
  ...jest.requireActual('@/lib/safety'),
  reportCalls: { reasons: jest.fn(), report: jest.fn() },
}));

const calls = jest.mocked(reportCalls);
const notReady = () =>
  new AppError({
    reason: 'media_not_ready',
    status: 409,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));

const ready = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <Report />
    </QueryClientProvider>,
  );
  await act(async () => jest.advanceTimersByTime(0));
  await press('h3.reason.fake');
  await press('h3.next');
  await press('h3.shots.add');
};

beforeEach(() => {
  jest.clearAllMocks();
  calls.reasons.mockReset();
  calls.report.mockReset();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  calls.reasons.mockResolvedValue([
    { key: 'fake', label_key: 'report.fake', sort: 1, human_within_1h: false },
  ]);
});

test('still being checked: sent again after 2 and 4 s with the same key, then done', async () => {
  calls.report
    .mockRejectedValueOnce(notReady())
    .mockRejectedValueOnce(notReady())
    .mockResolvedValueOnce({ public_ref: 'R-8', status: 'open' } as never);
  await ready();
  await press('h3.send');
  expect(calls.report).toHaveBeenCalledTimes(1);
  await act(async () => jest.advanceTimersByTime(1999));
  expect(calls.report).toHaveBeenCalledTimes(1);
  await act(async () => jest.advanceTimersByTime(1));
  expect(calls.report).toHaveBeenCalledTimes(2);
  await act(async () => jest.advanceTimersByTime(4000));
  expect(calls.report).toHaveBeenCalledTimes(3);
  const keys = new Set(calls.report.mock.calls.map(([, key]) => key));
  expect(keys.size).toBe(1);
  expect(screen.getByTestId('h3.sent.ref')).toHaveTextContent('Your reference: R-8');
});

test('still not ready after the last wait: it says so, and Send can be tried again', async () => {
  calls.report.mockRejectedValue(notReady());
  await ready();
  await press('h3.send');
  // Each wait starts only after the previous try settles: step through them.
  for (const wait of [2000, 4000, 8000]) await act(async () => jest.advanceTimersByTime(wait));
  expect(calls.report).toHaveBeenCalledTimes(4);
  expect(screen.getByTestId('h3.error')).toHaveTextContent(/still being checked/);
  expect(screen.getByTestId('h3.send').props.accessibilityState?.disabled).toBeFalsy();
});

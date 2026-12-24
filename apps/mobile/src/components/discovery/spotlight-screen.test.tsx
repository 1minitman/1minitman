import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import Spotlight from '@/app/spotlight';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { spotlightCalls, type SpotlightTurn } from '@/lib/spotlight';
import { useFlagsStore } from '@/stores/flags';

// MOD-07-MOB-09 (P-0910): MF6 against a stand-in API.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/spotlight', () => ({
  ...jest.requireActual('@/lib/spotlight'),
  spotlightCalls: { view: jest.fn(), setOptOut: jest.fn() },
}));

const calls = jest.mocked(spotlightCalls);
const turn = (status: SpotlightTurn['status']): SpotlightTurn => ({
  id: '0190f0f0-0000-7000-8000-00000000f501',
  status,
  starts_at: '2026-12-23T18:00:00.000Z',
  ends_at: '2026-12-23T19:00:00.000Z',
  impressions: 120,
  likes_received: 8,
  somewhats_received: 3,
});
const problem = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'r',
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
const show = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(
    <QueryClientProvider client={client}>
      <Spotlight />
    </QueryClientProvider>,
  );
  await flush();
};

afterEach(() => client?.clear());
beforeEach(() => {
  jest.clearAllMocks();
  useNetworkStore.setState({ online: true });
  useFlagsStore.getState().reset();
  useFlagsStore.getState().setFlags({ 'spotlight.enabled': true });
  calls.view.mockResolvedValue({ turn: turn('live'), opt_out: false });
});

describe('MF6 Spotlight', () => {
  it('live now with views, likes and somewhats', async () => {
    await show();
    expect(screen.getByTestId('screen.MF6')).toBeOnTheScreen();
    expect(screen.getByTestId('mf6.live')).toHaveTextContent(/You're in Spotlight now/);
    expect(screen.getByTestId('mf6.stats')).toHaveTextContent('120 views · 8 likes · 3 somewhats');
  });

  it('the next turn scheduled, with no time; none planned otherwise', async () => {
    calls.view.mockResolvedValue({ turn: turn('scheduled'), opt_out: false });
    await show();
    expect(screen.getByTestId('mf6.scheduled')).toHaveTextContent(/scheduled\.$/);
    expect(screen.queryByText(/18:00|19:00/)).toBeNull();
    await screen.unmount();
    calls.view.mockResolvedValue({ turn: null, opt_out: false });
    await show();
    expect(screen.getByTestId('mf6.none')).toBeOnTheScreen();
  });

  it('Free and Black Badge: Spotlight comes with Premium and Gold, no button', async () => {
    calls.view.mockRejectedValue(problem('entitlement', 403));
    await show();
    expect(screen.getByTestId('mf6.upsell')).toHaveTextContent(/Premium and Gold/);
    expect(screen.queryByTestId('mf6.optOut')).toBeNull();
  });

  it('the opt-out saves at once; a failure puts it back and says why; offline it is off', async () => {
    calls.setOptOut.mockResolvedValueOnce(true);
    await show();
    await fireEvent.press(screen.getByTestId('mf6.optOut'));
    await flush();
    expect(calls.setOptOut).toHaveBeenCalledWith(true);
    expect(screen.getByTestId('mf6.optOut').props.accessibilityState.checked).toBe(true);
    calls.setOptOut.mockRejectedValueOnce(problem('internal', 500));
    await fireEvent.press(screen.getByTestId('mf6.optOut'));
    await flush();
    expect(calls.setOptOut).toHaveBeenLastCalledWith(false);
    expect(screen.getByTestId('mf6.optOut').props.accessibilityState.checked).toBe(true);
    expect(screen.getByTestId('mf6.failure')).toBeOnTheScreen();
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('mf6.optOut').props.accessibilityState.disabled).toBe(true);
  });

  it('the flag off: unavailable, and nothing is asked; the server saying off says the same', async () => {
    useFlagsStore.getState().setFlags({ 'spotlight.enabled': false });
    await show();
    expect(screen.getByTestId('mf6.off')).toBeOnTheScreen();
    expect(calls.view).not.toHaveBeenCalled();
    await screen.unmount();
    useFlagsStore.getState().setFlags({ 'spotlight.enabled': true });
    calls.view.mockRejectedValue(problem('feature_disabled', 404));
    await show();
    expect(screen.getByTestId('mf6.error')).toHaveTextContent(/isn't available/);
    expect(screen.queryByTestId('mf6.retry')).toBeNull();
  });
});

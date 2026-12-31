import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { restoreStorePurchases, storeAvailable } from '@/lib/store';
import { useSessionStore } from '@/stores/session';
import { StoreIdentity } from '../store-identity';
import { RestorePurchases } from './restore-purchases';

// P-1341 (TRX-1116): BL1's "Restore purchases" and the store's buyer following the session. The
// store is a mock here (lib/store.test.ts covers the SDK calls themselves).

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/store', () => ({
  storeAvailable: jest.fn(() => true),
  restoreStorePurchases: jest.fn(),
  storeSignIn: jest.fn(async () => undefined),
  storeSignOut: jest.fn(async () => undefined),
}));
const store = jest.requireMock<{
  storeSignIn: jest.Mock;
  storeSignOut: jest.Mock;
}>('@/lib/store');
const restore = jest.mocked(restoreStorePurchases);
const BILLING = { banner: 'none', subscription: null };

const mount = async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={queryClient}>
      <RestorePurchases calls={{ restore: jest.fn() }} />
    </QueryClientProvider>,
  );
  return queryClient;
};

beforeEach(() => {
  jest.mocked(storeAvailable).mockReturnValue(true);
  useNetworkStore.setState({ online: true });
});

describe('BL1: Restore purchases', () => {
  test('not shown where this build has no store purchase', async () => {
    jest.mocked(storeAvailable).mockReturnValue(false);
    await mount();
    expect(screen.queryByTestId('bl1.restore')).toBeNull();
  });

  test('requested: says the plan follows shortly, and BL1 takes the answer’s billing', async () => {
    restore.mockResolvedValueOnce({ kind: 'requested', billing: BILLING as never });
    const queryClient = await mount();
    await fireEvent.press(screen.getByTestId('bl1.restore'));
    expect(screen.getByTestId('bl1.restore.done')).toHaveTextContent(
      "We're checking the store for your purchases. Your plan updates here within a minute.",
    );
    expect(queryClient.getQueryData(['billing'])).toEqual(BILLING);
    expect(screen.queryByTestId('bl1.restore.error')).toBeNull();
  });

  test('already this hour: says so, not an error', async () => {
    restore.mockResolvedValueOnce({ kind: 'already_requested', billing: BILLING as never });
    await mount();
    await fireEvent.press(screen.getByTestId('bl1.restore'));
    expect(screen.getByTestId('bl1.restore.done')).toHaveTextContent(/in the last hour/);
  });

  test('the store does not answer: its own error line; the button works again', async () => {
    restore.mockResolvedValueOnce({ kind: 'store_failed' });
    await mount();
    await fireEvent.press(screen.getByTestId('bl1.restore'));
    expect(screen.getByTestId('bl1.restore.error')).toHaveTextContent(
      "We couldn't reach the store. Check your connection and try again.",
    );
    expect(screen.getByTestId('bl1.restore')).toBeEnabled();
  });

  test('the API refuses: the refusal worded with its wait, never a bare place', async () => {
    restore.mockRejectedValueOnce(
      new AppError({
        reason: 'rate_limited',
        status: 429,
        requestId: 'req_1',
        retry: 'after',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: 30,
      }),
    );
    await mount();
    await fireEvent.press(screen.getByTestId('bl1.restore'));
    const line = screen.getByTestId('bl1.restore.error');
    expect(line).toHaveTextContent(/30 seconds/);
    expect(line).not.toHaveTextContent(/\{/);
  });

  test('offline: the button waits for the connection (never queued)', async () => {
    useNetworkStore.setState({ online: false });
    await mount();
    expect(screen.getByTestId('bl1.restore')).toBeDisabled();
    await act(async () => useNetworkStore.setState({ online: true }));
    expect(screen.getByTestId('bl1.restore')).toBeEnabled();
  });
});

describe("the store's buyer follows the session", () => {
  test('a member signs in: their id; they sign out: let go', async () => {
    await render(<StoreIdentity />);
    expect(store.storeSignOut).toHaveBeenCalledTimes(1);
    await act(async () =>
      useSessionStore.getState().setMember({ id: 'member-1', status: 'active' } as never),
    );
    expect(store.storeSignIn).toHaveBeenCalledWith('member-1');
    await act(async () => useSessionStore.getState().clear());
    expect(store.storeSignOut).toHaveBeenCalledTimes(2);
  });
});

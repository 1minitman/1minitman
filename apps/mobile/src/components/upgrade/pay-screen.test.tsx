import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as Zustand from 'zustand';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import Pay, { PAY_TIMING } from '@/app/upgrade/pay';
import { useNetworkStore } from '@/lib/network';
import { plansCalls } from '@/lib/plans';
import { profileCalls } from '@/lib/profile';
import {
  storeAvailable,
  storeBuy,
  storePackageFor,
  storeTrialPeriod,
  storeTrialEligible,
  useStoreMember,
} from '@/lib/store';
import { billingCalls } from '@/lib/billing';

// P-1341 part 2 (TRX-1116): P5 and GD5, MOD-10 §7's states and its test list: the sheet closed,
// paid but the plan not yet confirmed (the webhook still grants it), the store account belongs to
// another member, the network lost. The store and the API are mocks.

const mockParams: { plan?: string } = { plan: 'premium' };
const mockBack = jest.fn();
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ back: mockBack, push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('expo-screen-capture', () => ({
  usePreventScreenCapture: jest.fn(),
  enableAppSwitcherProtectionAsync: jest.fn(() => Promise.resolve()),
  disableAppSwitcherProtectionAsync: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/plans', () => ({ PLANS_KEY: ['plans'], plansCalls: { list: jest.fn() } }));
jest.mock('@/lib/profile', () => ({
  ENTITLEMENTS_KEY: ['me', 'entitlements'],
  profileCalls: { entitlements: jest.fn() },
}));
jest.mock('@/lib/billing', () => ({
  ...jest.requireActual<object>('@/lib/billing'),
  billingCalls: { trial: jest.fn() },
}));
jest.mock('@/lib/store', () => {
  const { create } = jest.requireActual<typeof Zustand>('zustand');
  return {
    storeAvailable: jest.fn(() => true),
    storeBuy: jest.fn(),
    storePackageFor: jest.fn(),
    storeProviderFor: () => 'app_store',
    storeTrialPeriod: jest.fn(() => ({ unit: 'day', count: 3 })),
    storeTrialEligible: jest.fn(async () => true),
    useStoreMember: create<{ id: string | null }>()(() => ({ id: 'member-1' })),
  };
});

const buy = jest.mocked(storeBuy);
const packageFor = jest.mocked(storePackageFor);
const entitlements = jest.mocked(profileCalls.entitlements);
const PACK = { identifier: 'premium_month', product: { priceString: '$9.99' } } as never;
const PLANS = {
  plans: [
    { code: 'premium', name_key: 'plan.premium', prices: [] },
    { code: 'gold', name_key: 'plan.gold', prices: [] },
  ],
} as never;

const NOT_ELIGIBLE = { eligible: false, trial_days: 3, reason: 'used', trial: null } as never;
const ELIGIBLE = { eligible: true, trial_days: 3, reason: null, trial: null } as never;
const TRIAL_PACK = {
  identifier: 'premium_month_trial',
  product: { priceString: '$9.99' },
} as never;

const mount = async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={queryClient}>
      <Pay />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.queryByTestId('pay.buy') ?? screen.getByTestId('pay.unavailable')).toBeTruthy(),
  );
};

beforeEach(() => {
  mockParams.plan = 'premium';
  useNetworkStore.setState({ online: true });
  jest.mocked(plansCalls.list).mockResolvedValue(PLANS);
  packageFor.mockResolvedValue(PACK);
  entitlements.mockResolvedValue({ plan: 'free' } as never);
  jest.mocked(billingCalls.trial).mockResolvedValue(NOT_ELIGIBLE);
  jest.mocked(storeAvailable).mockReturnValue(true);
  jest.mocked(storeTrialPeriod).mockReturnValue({ unit: 'day', count: 3 });
  jest.mocked(storeTrialEligible).mockResolvedValue(true);
  useStoreMember.setState({ id: 'member-1' });
  PAY_TIMING.pollMs = 10;
  PAY_TIMING.giveUpMs = 60;
});

test('ready: the price as the store words it, and Pay with the store', async () => {
  await mount();
  expect(screen.getByTestId('screen.P5')).toBeOnTheScreen();
  expect(screen.getByTestId('pay.price')).toHaveTextContent('$9.99 a month');
  expect(screen.getByTestId('pay.renews')).toHaveTextContent(
    'Renews every month until you cancel it in the App Store.',
  );
  expect(screen.getByTestId('pay.buy')).toHaveTextContent('Pay with the App Store');
  expect(screen.getByTestId('pay.buy')).toBeEnabled();
});

test('Gold is GD5', async () => {
  mockParams.plan = 'gold';
  await mount();
  expect(screen.getByTestId('screen.GD5')).toBeOnTheScreen();
  expect(packageFor).toHaveBeenCalledWith('gold', PLANS);
});

test('no package for the plan: unavailable, as before', async () => {
  packageFor.mockResolvedValue(null);
  await mount();
  expect(screen.getByTestId('pay.unavailable')).toBeOnTheScreen();
  expect(screen.queryByTestId('pay.buy')).toBeNull();
});

test('the sheet closed: back to ready, with no error', async () => {
  buy.mockResolvedValueOnce({ kind: 'cancelled' });
  await mount();
  await fireEvent.press(screen.getByTestId('pay.buy'));
  expect(screen.queryByTestId('pay.declined')).toBeNull();
  expect(screen.getByTestId('pay.buy')).toBeEnabled();
});

test('pending: said, and no second sheet while it waits', async () => {
  buy.mockResolvedValueOnce({ kind: 'pending' });
  await mount();
  await fireEvent.press(screen.getByTestId('pay.buy'));
  expect(screen.getByTestId('pay.pending')).toHaveTextContent(/waiting for approval/);
  expect(screen.getByTestId('pay.buy')).toBeDisabled();
});

test.each([
  ['network', /couldn't reach/],
  ['other_account', /another 1minitman member/],
  ['other', /didn't go through, and nothing was charged/],
] as const)('declined (%s): why, and Try again', async (why, words) => {
  buy.mockResolvedValueOnce({ kind: 'declined', why });
  await mount();
  await fireEvent.press(screen.getByTestId('pay.buy'));
  expect(screen.getByTestId('pay.declined')).toHaveTextContent(words);
  expect(screen.getByTestId('pay.buy')).toHaveTextContent(/Try again/);
  expect(screen.getByTestId('pay.buy')).toBeEnabled();
});

test('paid: confirming until the plan holds it; no second sheet', async () => {
  buy.mockResolvedValueOnce({ kind: 'paid' });
  entitlements
    .mockResolvedValueOnce({ plan: 'free' } as never)
    .mockResolvedValue({ plan: 'premium' } as never);
  await mount();
  await fireEvent.press(screen.getByTestId('pay.buy'));
  expect(screen.getByTestId('pay.confirming')).toHaveTextContent(/Setting up your plan/);
  expect(screen.queryByTestId('pay.buy')).toBeNull();
  await waitFor(() => expect(entitlements.mock.calls.length).toBeGreaterThanOrEqual(2));
  // Held: no "it will arrive" line after the wait would have run out.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
  expect(screen.queryByTestId('pay.slow')).toBeNull();
});

test('paid, but the plan does not come within the wait: it will still arrive; Done leaves', async () => {
  buy.mockResolvedValueOnce({ kind: 'paid' });
  await mount();
  await fireEvent.press(screen.getByTestId('pay.buy'));
  await waitFor(() => expect(screen.getByTestId('pay.slow')).toBeOnTheScreen());
  expect(screen.getByTestId('pay.slow')).toHaveTextContent(/payment went through/);
  await fireEvent.press(screen.getByTestId('pay.done'));
  expect(mockBack).toHaveBeenCalled();
});

test('offline: never queued; the button waits for the connection', async () => {
  useNetworkStore.setState({ online: false });
  await mount();
  expect(screen.getByTestId('pay.offline')).toBeOnTheScreen();
  expect(screen.getByTestId('pay.buy')).toBeDisabled();
  await act(async () => useNetworkStore.setState({ online: true }));
  expect(screen.getByTestId('pay.buy')).toBeEnabled();
});

describe('the Premium trial (GAP-MOD10-38)', () => {
  test('eligible, and the trial package exists: free for the days, then the price; the sheet sells the trial', async () => {
    jest.mocked(billingCalls.trial).mockResolvedValue(ELIGIBLE);
    packageFor.mockImplementation(async (_plan, _plans, _os, trial) => (trial ? TRIAL_PACK : PACK));
    buy.mockResolvedValueOnce({ kind: 'cancelled' });
    await mount();
    expect(screen.getByTestId('pay.price')).toHaveTextContent(
      'Free for 3 days, then $9.99 a month',
    );
    expect(screen.getByTestId('pay.buy')).toHaveTextContent(
      'Start your free trial with the App Store',
    );
    await fireEvent.press(screen.getByTestId('pay.buy'));
    expect(buy).toHaveBeenCalledWith(TRIAL_PACK);
  });

  test('eligible, but no trial package: the plain price', async () => {
    jest.mocked(billingCalls.trial).mockResolvedValue(ELIGIBLE);
    packageFor.mockImplementation(async (_plan, _plans, _os, trial) => (trial ? null : PACK));
    await mount();
    expect(screen.getByTestId('pay.price')).toHaveTextContent('$9.99 a month');
    expect(screen.getByTestId('pay.price')).not.toHaveTextContent(/Free/);
  });

  test('not eligible, or the read failed: never a trial', async () => {
    await mount();
    expect(screen.getByTestId('pay.price')).toHaveTextContent('$9.99 a month');
    expect(packageFor).not.toHaveBeenCalledWith('premium', PLANS, expect.anything(), true);
    jest.mocked(billingCalls.trial).mockRejectedValue(new Error('offline'));
    packageFor.mockClear();
    await mount();
    expect(screen.getAllByTestId('pay.price').at(-1)).not.toHaveTextContent(/Free/);
    expect(packageFor).not.toHaveBeenCalledWith('premium', PLANS, expect.anything(), true);
  });

  test('Gold has no trial: eligibility is not read', async () => {
    mockParams.plan = 'gold';
    await mount();
    expect(billingCalls.trial).not.toHaveBeenCalled();
  });
});

describe('the trial needs the API and the store to agree (reviewer, pull request 1285)', () => {
  beforeEach(() => {
    jest.mocked(billingCalls.trial).mockResolvedValue(ELIGIBLE);
    packageFor.mockImplementation(async (_plan, _plans, _os, trial) => (trial ? TRIAL_PACK : PACK));
  });

  test('the store gives no free trial on the trial product: the plain price', async () => {
    jest.mocked(storeTrialPeriod).mockReturnValue(null);
    await mount();
    expect(screen.getByTestId('pay.price')).toHaveTextContent('$9.99 a month');
    expect(screen.getByTestId('pay.price')).not.toHaveTextContent(/Free/);
  });

  test('this store account cannot have the trial: the plain price, and the sheet sells the plain package', async () => {
    jest.mocked(storeTrialEligible).mockResolvedValue(false);
    buy.mockResolvedValueOnce({ kind: 'cancelled' });
    await mount();
    expect(screen.getByTestId('pay.price')).not.toHaveTextContent(/Free/);
    await fireEvent.press(screen.getByTestId('pay.buy'));
    expect(buy).toHaveBeenCalledWith(PACK);
  });

  test("the store's trial is not the API's length: the store's days, which is what runs", async () => {
    jest.mocked(storeTrialPeriod).mockReturnValue({ unit: 'day', count: 7 });
    await mount();
    expect(screen.getByTestId('pay.price')).toHaveTextContent(
      'Free for 7 days, then $9.99 a month',
    );
  });

  test.each([
    [{ unit: 'month', count: 1 }, 'Free for 1 month, then $9.99 a month'],
    [{ unit: 'week', count: 2 }, 'Free for 2 weeks, then $9.99 a month'],
    [{ unit: 'year', count: 1 }, 'Free for 1 year, then $9.99 a month'],
    [{ unit: 'day', count: 1 }, 'Free for 1 day, then $9.99 a month'],
  ] as const)("the store's own unit, never turned into days (P-1364): %o", async (period, text) => {
    jest.mocked(storeTrialPeriod).mockReturnValue(period);
    await mount();
    expect(screen.getByTestId('pay.price')).toHaveTextContent(text);
  });
});

describe('before the store is ready', () => {
  test('a cold-start link: waits for the store to be signed in, then looks the package up', async () => {
    useStoreMember.setState({ id: null });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(
      <QueryClientProvider client={queryClient}>
        <Pay />
      </QueryClientProvider>,
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(packageFor).not.toHaveBeenCalled();
    expect(screen.queryByTestId('pay.unavailable')).toBeNull();
    await act(async () => useStoreMember.setState({ id: 'member-1' }));
    await waitFor(() => expect(screen.getByTestId('pay.buy')).toBeOnTheScreen());
  });

  test('a build with no store purchase: unavailable at once', async () => {
    jest.mocked(storeAvailable).mockReturnValue(false);
    useStoreMember.setState({ id: null });
    await mount();
    expect(screen.getByTestId('pay.unavailable')).toBeOnTheScreen();
    expect(packageFor).not.toHaveBeenCalled();
  });
});

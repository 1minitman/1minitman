import { palette } from '@1minitman/tokens';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as Zustand from 'zustand';
import Plans from '@/app/upgrade/plans';
import { useNetworkStore } from '@/lib/network';
import { plansCalls } from '@/lib/plans';
import { profileCalls } from '@/lib/profile';
import { storeAvailable, storePackageFor, useStoreMember } from '@/lib/store';
import { upgradeCalls } from '@/lib/upgrade';

// D15 (MOD-10-MOB-01, P-1434) against a stand-in API, store and router. Synthetic values only.
const mockParams: { plan?: string } = {};
const mockRouter = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => mockRouter,
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/plans', () => ({ PLANS_KEY: ['plans'], plansCalls: { list: jest.fn() } }));
jest.mock('@/lib/profile', () => ({
  ENTITLEMENTS_KEY: ['me', 'entitlements'],
  profileCalls: { entitlements: jest.fn() },
}));
jest.mock('@/lib/upgrade', () => ({
  ...jest.requireActual<object>('@/lib/upgrade'),
  upgradeCalls: { view: jest.fn() },
}));
jest.mock('@/lib/billing', () => ({
  ...jest.requireActual<object>('@/lib/billing'),
  usePurchaseLinkOut: () => null,
}));
jest.mock('@/lib/store', () => {
  const { create } = jest.requireActual<typeof Zustand>('zustand');
  return {
    storeAvailable: jest.fn(() => true),
    storePackageFor: jest.fn(),
    useStoreMember: create<{ id: string | null }>()(() => ({ id: 'member-1' })),
  };
});

const RING = { light: palette.ink, dark: palette.paper };
const PLANS = {
  plans: [
    {
      code: 'free',
      rank: 0,
      name_key: 'plan.free',
      tagline_key: null,
      key_perk_keys: [],
      tier_colour: RING,
      prices: [],
    },
    {
      code: 'gold',
      rank: 2,
      name_key: 'plan.gold',
      tagline_key: null,
      key_perk_keys: ['perk.unknown'],
      tier_colour: RING,
      prices: [],
    },
    {
      code: 'premium',
      rank: 1,
      name_key: 'plan.premium',
      tagline_key: null,
      key_perk_keys: [],
      tier_colour: RING,
      prices: [],
    },
  ],
} as never;
const held = (plan: string, is_verified = true) =>
  ({ plan, is_verified, role: 'CLASSIC', is_restricted: false, entitlements: {} }) as never;

const mount = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <Plans />
    </QueryClientProvider>,
  );
  await screen.findByTestId('d15.plan.premium');
};

beforeEach(() => {
  jest.clearAllMocks();
  delete mockParams.plan;
  useNetworkStore.setState({ online: true });
  jest.mocked(plansCalls.list).mockResolvedValue(PLANS);
  jest.mocked(profileCalls.entitlements).mockResolvedValue(held('free'));
  jest.mocked(storeAvailable).mockReturnValue(true);
  jest
    .mocked(storePackageFor)
    .mockImplementation(
      async (plan: string) =>
        ({ product: { priceString: plan === 'gold' ? '$19.99' : '$9.99' } }) as never,
    );
  useStoreMember.setState({ id: 'member-1' });
});

test('the paid plans by rank with the store prices; premium picked; unknown perks hidden', async () => {
  await mount();
  const ids = screen.getAllByRole('radio').map((node) => node.props.testID);
  expect(ids).toEqual(['d15.plan.premium', 'd15.plan.gold']);
  await waitFor(() => expect(screen.getByTestId('d15.price.gold')).toHaveTextContent('$19.99'));
  expect(screen.getByTestId('d15.price.premium')).toHaveTextContent('$9.99');
  expect(screen.getByTestId('d15.plan.premium').props.accessibilityState.checked).toBe(true);
  expect(screen.queryByTestId('d15.perks.gold')).toBeNull();
});

test('no store price: "the price shows at checkout", never a number of ours', async () => {
  jest.mocked(storeAvailable).mockReturnValue(false);
  await mount();
  expect(screen.getByTestId('d15.price.premium')).toHaveTextContent('The price shows at checkout');
});

test('the route names gold: gold is picked; a Premium member sees Premium as theirs and cannot pick it', async () => {
  mockParams.plan = 'gold';
  jest.mocked(profileCalls.entitlements).mockResolvedValue(held('premium'));
  await mount();
  await screen.findByTestId('d15.current.premium');
  expect(screen.getByTestId('d15.plan.gold').props.accessibilityState.checked).toBe(true);
  expect(screen.getByTestId('d15.plan.premium').props.accessibilityState.disabled).toBe(true);
});

test('Continue goes to the first step not done', async () => {
  jest.mocked(upgradeCalls.view).mockResolvedValue({
    steps: [
      { step: 'lifestyle', done: false },
      { step: 'pay', done: false },
    ],
  } as never);
  await mount();
  await fireEvent.press(await screen.findByTestId('d15.continue'));
  await waitFor(() =>
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/lifestyle?flow=premium'),
  );
  expect(upgradeCalls.view).toHaveBeenCalledWith('premium');
});

test('only pay left and no store, no web app: says buying is not available here', async () => {
  jest.mocked(storeAvailable).mockReturnValue(false);
  jest
    .mocked(upgradeCalls.view)
    .mockResolvedValue({ steps: [{ step: 'pay', done: false }] } as never);
  await mount();
  await fireEvent.press(await screen.findByTestId('d15.continue'));
  expect(await screen.findByTestId('d15.unavailable')).toBeOnTheScreen();
  expect(mockRouter.push).not.toHaveBeenCalled();
});

test('unverified: the plans and prices, no Continue, and why (until B0, MOD-06-MOB-01)', async () => {
  jest.mocked(profileCalls.entitlements).mockResolvedValue(held('free', false));
  await mount();
  expect(await screen.findByTestId('d15.verifyFirst')).toBeOnTheScreen();
  expect(screen.queryByTestId('d15.continue')).toBeNull();
});

test('Gold held: nothing to pick, says so; Billing opens BL1', async () => {
  jest.mocked(profileCalls.entitlements).mockResolvedValue(held('gold'));
  await mount();
  expect(await screen.findByTestId('d15.top')).toBeOnTheScreen();
  expect(screen.queryByTestId('d15.continue')).toBeNull();
  await fireEvent.press(screen.getByTestId('d15.billing'));
  expect(mockRouter.push).toHaveBeenCalledWith('/billing');
});

test('offline: Continue is off', async () => {
  useNetworkStore.setState({ online: false });
  await mount();
  expect(await screen.findByTestId('d15.continue')).toBeDisabled();
  expect(screen.getByTestId('d15.offline')).toBeOnTheScreen();
});

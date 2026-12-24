import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import LikesScreen from '@/app/(tabs)/likes';
import LikesFilterScreen from '@/app/likes-filter';
import { AppError } from '@/lib/errors';
import { likesCalls, useLikesFilterStore } from '@/lib/likes';
import { useNetworkStore } from '@/lib/network';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { useFlagsStore } from '@/stores/flags';

// MOD-07-MOB-06's D7F (P-0909): the entry on D7 and the sort and filter, against a stand-in API.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/likes', () => ({
  ...jest.requireActual('@/lib/likes'),
  likesCalls: { page: jest.fn(), summary: jest.fn(), saveFilter: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));

const calls = jest.mocked(likesCalls);
const plan = (sortFilter: boolean) =>
  ({
    role: 'CLASSIC',
    plan: 'premium',
    is_verified: true,
    is_restricted: false,
    entitlements: { 'likes.sort_filter': sortFilter, 'likes.see_who': true },
  }) as never;
const EMPTY = { items: [], count: 0, next_cursor: null, has_more: false };
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const show = async (ui: ReactElement) => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  await flush();
};

afterEach(() => client?.clear());
beforeEach(() => {
  jest.clearAllMocks();
  useNetworkStore.setState({ online: true });
  useLikesFilterStore.setState({ filter: null });
  calls.page.mockResolvedValue(EMPTY);
  calls.summary.mockResolvedValue({ new_likes: 0, counts: { like: 4, somewhat: 2, direct: 1 } });
  jest.mocked(profileCalls.entitlements).mockResolvedValue(plan(true));
});

describe('D7 entry', () => {
  it('Premium: Sort & filter on Liked you only; the applied filter is read with', async () => {
    await show(<LikesScreen />);
    await fireEvent.press(screen.getByTestId('likes.filter'));
    expect(mockRouter.push).toHaveBeenCalledWith('/likes-filter');
    await fireEvent.press(screen.getByTestId('likes.tab.sent'));
    expect(screen.queryByTestId('likes.filter')).toBeNull();
    await screen.unmount();
    const filter = { sort: 'specs' as const, kinds: ['somewhat' as const] };
    useLikesFilterStore.setState({ filter });
    await show(<LikesScreen />);
    expect(calls.page).toHaveBeenLastCalledWith('received', undefined, filter);
    expect(screen.getByTestId('likes.filter')).toHaveTextContent('Sort & filter (on)');
  });

  it('pages loaded under one filter are not kept under another', async () => {
    const like = (n: number) => ({
      blurred: false as const,
      user_id: `0190f0f0-0000-7000-8000-00000000e00${n}`,
      nickname: `Member ${n}`,
      age: 30,
      photo_url: null,
      kind: 'like' as const,
      created_at: '2026-12-23T10:00:00.000Z',
    });
    calls.page.mockImplementation(async (_direction, cursor) =>
      cursor
        ? { items: [like(2)], count: 2, next_cursor: null, has_more: false }
        : { items: [like(1)], count: 2, next_cursor: 'c2', has_more: true },
    );
    await show(<LikesScreen />);
    await fireEvent.press(screen.getByTestId('likes.more'));
    await flush();
    expect(screen.getByText('Member 2, 30')).toBeOnTheScreen();
    await act(async () =>
      useLikesFilterStore.setState({ filter: { sort: 'near', kinds: ['like'] } }),
    );
    await flush();
    expect(screen.queryByText('Member 2, 30')).toBeNull();
    expect(screen.getByText('Member 1, 30')).toBeOnTheScreen();
  });

  it('a filter left from earlier is not read with once the entitlement is gone', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(plan(false));
    useLikesFilterStore.setState({ filter: { sort: 'near', kinds: ['like'] } });
    await show(<LikesScreen />);
    expect(calls.page).toHaveBeenLastCalledWith('received', undefined, null);
    expect(calls.page).not.toHaveBeenCalledWith('received', undefined, {
      sort: 'near',
      kinds: ['like'],
    });
  });

  it('ES2 links to Spotlight only while it is on (P-0910)', async () => {
    await show(<LikesScreen />);
    expect(screen.queryByTestId('likes.spotlight')).toBeNull();
    await screen.unmount();
    useFlagsStore.getState().setFlags({ 'spotlight.enabled': true });
    await show(<LikesScreen />);
    await fireEvent.press(screen.getByTestId('likes.spotlight'));
    expect(mockRouter.push).toHaveBeenCalledWith('/spotlight');
    useFlagsStore.getState().reset();
  });

  it('without likes.sort_filter: the lock in words, no button (no D15 yet)', async () => {
    jest.mocked(profileCalls.entitlements).mockResolvedValue(plan(false));
    await show(<LikesScreen />);
    expect(screen.queryByTestId('likes.filter')).toBeNull();
    expect(screen.getByTestId('likes.filterLocked')).toHaveTextContent(/come with Premium/);
  });
});

describe('D7F sort and filter', () => {
  it('opens on the defaults: newest, every kind with its count, all 7 people', async () => {
    await show(<LikesFilterScreen />);
    expect(screen.getByTestId('d7f.sort.new').props.accessibilityState).toEqual({ checked: true });
    for (const kind of ['like', 'somewhat', 'direct']) {
      expect(screen.getByTestId(`d7f.kind.${kind}`).props.accessibilityState).toEqual({
        checked: true,
      });
    }
    expect(screen.getByTestId('d7f.kind.like').props.accessibilityLabel).toBe('Like, 4');
    expect(screen.getByTestId('d7f.apply')).toHaveTextContent('Show 7 people');
  });

  it('chosen sort and kinds are saved; D7 then reads with them; back to D7', async () => {
    calls.saveFilter.mockImplementation(async (filter) => filter);
    await show(<LikesFilterScreen />);
    await fireEvent.press(screen.getByTestId('d7f.sort.specs'));
    await fireEvent.press(screen.getByTestId('d7f.kind.like'));
    expect(screen.getByTestId('d7f.apply')).toHaveTextContent('Show 3 people');
    await fireEvent.press(screen.getByTestId('d7f.apply'));
    await flush();
    expect(calls.saveFilter).toHaveBeenCalledWith({ sort: 'specs', kinds: ['somewhat', 'direct'] });
    expect(useLikesFilterStore.getState().filter).toEqual({
      sort: 'specs',
      kinds: ['somewhat', 'direct'],
    });
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('the last kind cannot be turned off; a kind turned back on keeps the order; Reset', async () => {
    await show(<LikesFilterScreen />);
    await fireEvent.press(screen.getByTestId('d7f.kind.like'));
    await fireEvent.press(screen.getByTestId('d7f.kind.somewhat'));
    await fireEvent.press(screen.getByTestId('d7f.kind.direct'));
    expect(screen.getByTestId('d7f.kind.direct').props.accessibilityState).toEqual({
      checked: true,
    });
    await fireEvent.press(screen.getByTestId('d7f.kind.like'));
    calls.saveFilter.mockImplementation(async (filter) => filter);
    await fireEvent.press(screen.getByTestId('d7f.apply'));
    await flush();
    expect(calls.saveFilter).toHaveBeenLastCalledWith({ sort: 'new', kinds: ['like', 'direct'] });
    await screen.unmount();
    await show(<LikesFilterScreen />);
    // Opens on the filter applied this session.
    expect(screen.getByTestId('d7f.kind.somewhat').props.accessibilityState).toEqual({
      checked: false,
    });
    await fireEvent.press(screen.getByTestId('d7f.reset'));
    expect(screen.getByTestId('d7f.apply')).toHaveTextContent('Show 7 people');
  });

  it('refused for the plan: says so and reads the entitlements again; offline, Apply is off', async () => {
    calls.saveFilter.mockRejectedValue(
      new AppError({
        reason: 'entitlement',
        status: 403,
        requestId: 'r',
        retry: 'upgrade',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await show(<LikesFilterScreen />);
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    await fireEvent.press(screen.getByTestId('d7f.apply'));
    await flush();
    expect(screen.getByTestId('d7f.error')).toHaveTextContent(/come with Premium/);
    expect(useLikesFilterStore.getState().filter).toBeNull();
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ENTITLEMENTS_KEY });
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('d7f.apply')).toBeDisabled();
  });
});

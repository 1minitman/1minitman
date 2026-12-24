import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import SomeoneCurious from '@/app/maybe';
import { AppError } from '@/lib/errors';
import { likesCalls } from '@/lib/likes';
import { profileCalls } from '@/lib/profile';

// MOD-07-MOB-08 (P-0884): MF1 one-sided against a stand-in API.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/likes', () => ({
  ...jest.requireActual('@/lib/likes'),
  likesCalls: { page: jest.fn(), summary: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));

const summary = jest.mocked(likesCalls.summary);
const plan = (seeWho: boolean) =>
  ({
    role: 'ACTIVE',
    plan: 'free',
    is_verified: false,
    is_restricted: false,
    entitlements: { 'likes.see_who': seeWho },
  }) as never;
const counts = (somewhat: number) => ({
  new_likes: 0,
  counts: { like: 2, somewhat, direct: 0 },
});
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const show = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(
    <QueryClientProvider client={client}>
      <SomeoneCurious />
    </QueryClientProvider>,
  );
  await flush();
};

afterEach(() => client?.clear());
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(profileCalls.entitlements).mockResolvedValue(plan(false));
});

describe('MF1 someone is curious', () => {
  it('how many, never who; the Black Badge line; See in Likes opens D7', async () => {
    summary.mockResolvedValue(counts(3));
    await show();
    expect(screen.getByTestId('screen.MF1.oneSided')).toBeOnTheScreen();
    expect(screen.getByTestId('maybe.count')).toHaveTextContent(
      '3 people are a little curious about you',
    );
    expect(screen.getByTestId('maybe.seeWho')).toHaveTextContent(/Black Badge/);
    expect(likesCalls.page).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('maybe.seeInLikes'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/likes');
  });

  it('one person; a member who sees who has no Black Badge line', async () => {
    summary.mockResolvedValue(counts(1));
    jest.mocked(profileCalls.entitlements).mockResolvedValue(plan(true));
    await show();
    expect(screen.getByTestId('maybe.count')).toHaveTextContent(
      '1 person is a little curious about you',
    );
    expect(screen.queryByTestId('maybe.seeWho')).toBeNull();
  });

  it('none says so; a failed read says why, with Retry', async () => {
    summary.mockResolvedValue(counts(0));
    await show();
    expect(screen.getByTestId('maybe.none')).toBeOnTheScreen();
    await screen.unmount();
    summary.mockRejectedValueOnce(
      new AppError({
        reason: 'internal',
        status: 500,
        requestId: 'r',
        retry: 'never',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await show();
    expect(screen.getByTestId('maybe.error')).toBeOnTheScreen();
    summary.mockResolvedValue(counts(2));
    await fireEvent.press(screen.getByTestId('maybe.retry'));
    await flush();
    expect(screen.getByTestId('maybe.count')).toBeOnTheScreen();
  });
});

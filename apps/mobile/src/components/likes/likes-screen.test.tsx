import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import LikesScreen from '@/app/(tabs)/likes';
import { AppError } from '@/lib/errors';
import { likesCalls, type LikeItem, type LikesPage } from '@/lib/likes';
import { profileCalls } from '@/lib/profile';

// MOD-07-MOB-06 (P-0679): D7 against a stand-in API.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
jest.mock('@/lib/likes', () => ({
  ...jest.requireActual('@/lib/likes'),
  likesCalls: { page: jest.fn(), summary: jest.fn() },
}));

const calls = jest.mocked(likesCalls);
const AT = '2026-12-18T10:00:00.000Z';
const seen = (n: number, kind: 'like' | 'somewhat' | 'direct' = 'like'): LikeItem => ({
  blurred: false,
  user_id: `0190f0f0-0000-7000-8000-00000000000${n}`,
  nickname: ['Amaka', 'Bisi', 'Chidi'][n - 1]!,
  age: 25 + n,
  photo_url: null,
  kind,
  created_at: AT,
});
const hidden: LikeItem = {
  blurred: true,
  blurred_photo_url: 'https://media.example.test/blur.webp',
  kind: 'somewhat',
  created_at: AT,
};
const pageOf = (items: LikeItem[], extra: Partial<LikesPage> = {}): LikesPage => ({
  items,
  count: items.length,
  next_cursor: null,
  has_more: false,
  ...extra,
});
const problem = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'backoff',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <LikesScreen />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  for (const mock of [calls.page, calls.summary, mockRouter.push]) mock.mockReset();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  calls.summary.mockResolvedValue({ new_likes: 2, counts: { like: 1, somewhat: 1, direct: 0 } });
  calls.page.mockImplementation(async (direction) =>
    direction === 'received' ? pageOf([seen(1), seen(2, 'somewhat')]) : pageOf([seen(3, 'direct')]),
  );
});

describe('D7 Likes', () => {
  it('shows who liked the member, with the kind; the new-likes line from the summary', async () => {
    await open();
    expect(await screen.findByText('Amaka, 26')).toBeOnTheScreen();
    expect(calls.page).toHaveBeenCalledWith('received', undefined, null);
    expect(screen.getByTestId('likes.item.1').props.accessibilityLabel).toBe('Bisi, 27, Somewhat');
    expect(await screen.findByTestId('likes.new')).toHaveTextContent('2 new');
    expect(screen.getByTestId('likes.tab.received').props.accessibilityState).toMatchObject({
      selected: true,
    });
  });

  it('the other tab shows whom the member liked', async () => {
    await open();
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('likes.tab.sent'));
    expect(await screen.findByText('Chidi, 28')).toBeOnTheScreen();
    expect(screen.getByText('Direct Spec')).toBeOnTheScreen();
    expect(calls.page).toHaveBeenCalledWith('sent', undefined, null);
  });

  it('a blurred like shows its kind and blurred image only, never who; the note has no button', async () => {
    calls.page.mockResolvedValue(pageOf([hidden]));
    await open();
    const tile = await screen.findByTestId('likes.item.0');
    expect(tile.props.accessibilityLabel).toBe('Someone sent you a Somewhat');
    expect(screen.getByTestId('likes.blurredNote')).toBeOnTheScreen();
    expect(screen.queryByText(/,\s\d\d/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Verify|Upgrade/ })).toBeNull();
  });

  it('blurred likes: a verified member gets "Get Premium" to D15; below the Black Badge, none (P-1436)', async () => {
    calls.page.mockResolvedValue(pageOf([hidden]));
    jest
      .mocked(profileCalls.entitlements)
      .mockResolvedValue({ plan: 'free', is_verified: true, entitlements: {} } as never);
    await open();
    await fireEvent.press(await screen.findByTestId('likes.upsell'));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/plans?plan=premium');
  });

  it('blurred likes for an unverified member: the note, no button (P-1436)', async () => {
    calls.page.mockResolvedValue(pageOf([hidden]));
    jest
      .mocked(profileCalls.entitlements)
      .mockResolvedValue({ plan: 'free', is_verified: false, entitlements: {} } as never);
    await open();
    expect(await screen.findByTestId('likes.blurredNote')).toBeOnTheScreen();
    expect(screen.queryByTestId('likes.upsell')).toBeNull();
  });

  it('a like that shows who opens their profile, from Likes (P-0698)', async () => {
    await open();
    const tile = await screen.findByTestId('likes.item.0');
    expect(tile.props.accessibilityRole).toBe('button');
    await fireEvent.press(tile);
    expect(mockRouter.push).toHaveBeenCalledWith(
      '/spec/0190f0f0-0000-7000-8000-000000000001?tab=likes',
    );
  });

  it('a blurred like opens nothing and carries no id: not a button, no link, no name', async () => {
    calls.page.mockResolvedValue(pageOf([{ ...hidden, kind: 'like' }]));
    await open();
    const tile = await screen.findByTestId('likes.item.0');
    expect(tile.props.accessibilityRole).toBeUndefined();
    expect(tile.props.onPress).toBeUndefined();
    expect(tile.props.accessibilityLabel).toBe('Someone sent you a Like');
    await fireEvent.press(tile);
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('a blurred somewhat opens MF1 one-sided, with no id in the link or label (P-0884)', async () => {
    calls.page.mockResolvedValue(pageOf([hidden]));
    await open();
    const tile = await screen.findByTestId('likes.item.0');
    expect(tile.props.accessibilityRole).toBe('button');
    expect(tile.props.accessibilityLabel).toBe('Someone sent you a Somewhat');
    await fireEvent.press(tile);
    expect(mockRouter.push).toHaveBeenCalledWith('/maybe');
  });

  it('Load more adds the next page; a failure there says so and keeps what is shown', async () => {
    calls.page
      .mockResolvedValueOnce(pageOf([seen(1)], { next_cursor: 'c2', has_more: true }))
      .mockRejectedValueOnce(problem('dependency_unavailable', 503))
      .mockResolvedValueOnce(pageOf([seen(2)]));
    await open();
    await screen.findByText('Amaka, 26');
    await fireEvent.press(screen.getByTestId('likes.more'));
    expect(await screen.findByTestId('likes.moreFailed')).toBeOnTheScreen();
    expect(screen.getByText('Amaka, 26')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('likes.more'));
    expect(await screen.findByText('Bisi, 27')).toBeOnTheScreen();
    expect(calls.page).toHaveBeenLastCalledWith('received', 'c2', null);
    await waitFor(() => expect(screen.queryByTestId('likes.more')).toBeNull());
  });

  it('empty: ES2, by tab', async () => {
    calls.page.mockResolvedValue(pageOf([]));
    calls.summary.mockResolvedValue({ new_likes: 0, counts: { like: 0, somewhat: 0, direct: 0 } });
    await open();
    expect(await screen.findByText('No likes yet.')).toBeOnTheScreen();
    expect(screen.queryByTestId('likes.new')).toBeNull();
    // P-1190: ES2 links to the member's own profile, PM1 and PM3.
    await fireEvent.press(screen.getByTestId('likes.empty.editProfile'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/profile/edit');
    await fireEvent.press(screen.getByTestId('likes.empty.about'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/profile/about');
    await fireEvent.press(screen.getByTestId('likes.tab.sent'));
    expect(await screen.findByText("You haven't liked anyone yet.")).toBeOnTheScreen();
    expect(screen.queryByTestId('likes.empty.editProfile')).toBeNull();
  });

  it('a failed read says so and can be tried again', async () => {
    calls.page.mockRejectedValueOnce(problem('dependency_unavailable', 503));
    await open();
    expect(await screen.findByTestId('likes.error')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('likes.retry'));
    expect(await screen.findByText('Amaka, 26')).toBeOnTheScreen();
  });

  it('loads with a skeleton', async () => {
    calls.page.mockReturnValue(new Promise<LikesPage>(() => {}));
    await open();
    expect(screen.getByTestId('likes.loading')).toBeOnTheScreen();
  });
});

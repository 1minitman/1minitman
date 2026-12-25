import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import CallScreen from '@/app/call/[id]';
import { api } from '@/lib/api';
import { chatsCalls } from '@/lib/chats';
import { AppError } from '@/lib/errors';
import { profileCalls } from '@/lib/profile';
import { useFlagsStore } from '@/stores/flags';

// MOD-08-MOB-07 (P-0816): MF4's launch states against a stand-in API and router.
const CID = '0190f0f0-0000-7000-8000-00000000c001';
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ id: '0190f0f0-0000-7000-8000-00000000c001' }),
  Stack: { Screen: () => null },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/chats', () => ({
  ...jest.requireActual('@/lib/chats'),
  chatsCalls: { conversations: jest.fn(), freshMatches: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));

const entitlements = jest.mocked(profileCalls.entitlements);
const plan = (calls: boolean) =>
  ({
    role: 'member',
    plan: calls ? 'gold' : 'premium',
    is_verified: true,
    is_restricted: false,
    entitlements: { 'calls.audio_video': calls },
  }) as never;
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <CallScreen />
    </QueryClientProvider>,
  );
  await flush();
};

beforeEach(() => {
  jest.clearAllMocks();
  useFlagsStore.getState().reset();
  entitlements.mockResolvedValue(plan(true));
  jest.mocked(chatsCalls.conversations).mockResolvedValue({
    items: [
      {
        conversation_id: CID,
        kind: 'match',
        state: 'open',
        match_id: null,
        other_user_id: '0190f0f0-0000-7000-8000-0000000000e2',
        other_nickname: 'Tunde',
        other_photo_url: null,
        last_message_at: null,
        last_message_preview: null,
        unread_count: 0,
        holds_slot: true,
        muted: false,
        read_only_reason: null,
      },
    ],
    next_cursor: null,
    has_more: false,
  });
});

describe('MF4 calls at launch', () => {
  it('calls off (the default): "Coming soon", without asking for the entitlements', async () => {
    await open();
    expect(screen.getByTestId('screen.MF4')).toBeOnTheScreen();
    expect(screen.getByTestId('mf4.soon')).toHaveTextContent(/Calls are coming soon/);
    expect(screen.getByTestId('mf4.soon')).toHaveTextContent(/call Tunde here soon/);
    expect(entitlements).not.toHaveBeenCalled();
  });

  it('calls on without Gold: "Calls come with Gold", with no upgrade button', async () => {
    useFlagsStore.getState().setFlags({ 'calls.enabled': true });
    entitlements.mockResolvedValue(plan(false));
    await open();
    expect(screen.getByTestId('mf4.notGold')).toHaveTextContent('Calls come with Gold.');
    expect(screen.queryByTestId('mf4.soon')).toBeNull();
    expect(screen.queryByText(/upgrade/i)).toBeNull();
  });

  it('calls on and the entitlement not listed counts as not on Gold', async () => {
    useFlagsStore.getState().setFlags({ 'calls.enabled': true });
    entitlements.mockResolvedValue({
      role: 'member',
      plan: 'gold',
      is_verified: true,
      is_restricted: false,
      entitlements: {},
    } as never);
    await open();
    expect(screen.getByTestId('mf4.notGold')).toBeOnTheScreen();
  });

  // P-1013 (TRX-789) M8: a failed entitlements read is an error with Retry, never "not Gold".
  it('calls on and the entitlements read fails: the error with Retry, not "Calls come with Gold"', async () => {
    useFlagsStore.getState().setFlags({ 'calls.enabled': true });
    entitlements.mockRejectedValueOnce(
      new AppError({
        reason: 'dependency_unavailable',
        status: 503,
        requestId: 'req-1',
        retry: 'backoff',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await open();
    expect(screen.queryByTestId('mf4.notGold')).toBeNull();
    expect(screen.getByTestId('mf4.error')).toHaveTextContent(
      "We can't reach our servers right now. Try again in a moment.",
    );
    await fireEvent.press(screen.getByTestId('mf4.retry'));
    await flush();
    expect(entitlements).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('mf4.soon')).toBeOnTheScreen();
  });

  it('calls on with Gold: still "Coming soon" (calling comes after launch)', async () => {
    useFlagsStore.getState().setFlags({ 'calls.enabled': true });
    await open();
    expect(entitlements).toHaveBeenCalled();
    expect(screen.getByTestId('mf4.soon')).toBeOnTheScreen();
  });

  it('never reaches a call endpoint', async () => {
    const post = jest.spyOn(api, 'POST');
    useFlagsStore.getState().setFlags({ 'calls.enabled': true });
    await open();
    expect(post).not.toHaveBeenCalled();
  });

  it('back returns to the chat', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('mf4.backToChat'));
    expect(mockRouter.back).toHaveBeenCalled();
  });
});

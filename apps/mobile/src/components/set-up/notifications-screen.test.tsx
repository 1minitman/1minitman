import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render as renderTree, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { askForPush, pushToken } from '@/lib/permissions/notifications';
import { registerPushToken } from '@/lib/sign-up/setup-calls';
import { refused } from '@/components/sign-up/test-errors';
import { NotificationsScreen } from './notifications-screen';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }));
jest.mock('@/lib/permissions/notifications', () => ({
  PUSH_ACCESS_KEY: ['permissions', 'push'],
  askForPush: jest.fn(),
  pushToken: jest.fn(),
}));
jest.mock('@/lib/sign-up/setup-calls', () => ({
  ...jest.requireActual<object>('@/lib/sign-up/setup-calls'),
  registerPushToken: jest.fn(() => Promise.resolve()),
}));
// C7 marks D5's push answer stale (P-1192), so it renders inside a query client.
const render = (ui: ReactElement) =>
  renderTree(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );
const ask = jest.mocked(askForPush);
const token = jest.mocked(pushToken);
const register = jest.mocked(registerPushToken);

afterEach(() => {
  jest.clearAllMocks();
  mockRouter.canGoBack.mockReturnValue(true);
});

describe('C7 · Notifications (outside sign-up, MOD-11 rule 11)', () => {
  it('shows the board’s words and samples, with no sign-up progress', async () => {
    await render(<NotificationsScreen platform="ios" />);
    expect(screen.getByRole('header')).toHaveTextContent('Know the moment someone likes you');
    // P-1372: the owner dropped "Choose exactly which ones in Settings." until NT1 ships (GAP-MOD11-86).
    expect(screen.getByText('Only likes, matches and messages. Never ads.')).toBeOnTheScreen();
    // Decorative: hidden from screen readers, but drawn.
    expect(
      screen.getByText('Someone in Lagos liked your spec', { includeHiddenElements: true }),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks the system, registers the token with what was allowed, and goes back', async () => {
    ask.mockResolvedValue('provisional');
    token.mockResolvedValue('ExponentPushToken[abc]');
    await render(<NotificationsScreen platform="ios" />);
    await fireEvent.press(screen.getByTestId('notifications.allow'));
    await waitFor(() => expect(mockRouter.back).toHaveBeenCalled());
    expect(register).toHaveBeenCalledWith({
      token: 'ExponentPushToken[abc]',
      platform: 'ios',
      os_permission: 'provisional',
    });
  });

  it('a refusal is registered too, so NT1 can say "Off in phone settings"', async () => {
    ask.mockResolvedValue('denied');
    token.mockResolvedValue('ExpoPushToken[def]');
    await render(<NotificationsScreen platform="android" />);
    await fireEvent.press(screen.getByTestId('notifications.allow'));
    await waitFor(() =>
      expect(register).toHaveBeenCalledWith({
        token: 'ExpoPushToken[def]',
        platform: 'android',
        os_permission: 'denied',
      }),
    );
  });

  it('no token (GAP-MOD03-106): nothing is registered; it still returns', async () => {
    ask.mockResolvedValue('granted');
    token.mockResolvedValue(null);
    await render(<NotificationsScreen platform="android" />);
    await fireEvent.press(screen.getByTestId('notifications.allow'));
    await waitFor(() => expect(mockRouter.back).toHaveBeenCalled());
    expect(register).not.toHaveBeenCalled();
  });

  it('a failed registration shows the error and stays', async () => {
    ask.mockResolvedValue('granted');
    token.mockResolvedValue('ExponentPushToken[abc]');
    register.mockRejectedValueOnce(refused('dependency_unavailable', { status: 503 }));
    await render(<NotificationsScreen platform="ios" />);
    await fireEvent.press(screen.getByTestId('notifications.allow'));
    expect(await screen.findByTestId('notifications.error')).toBeOnTheScreen();
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('"Not now" and Back return; opened directly, they go to My Specs', async () => {
    await render(<NotificationsScreen platform="ios" />);
    await fireEvent.press(screen.getByTestId('notifications.notNow'));
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    mockRouter.canGoBack.mockReturnValue(false);
    await fireEvent.press(screen.getByTestId('nav.back'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/specs');
    expect(ask).not.toHaveBeenCalled();
  });
});

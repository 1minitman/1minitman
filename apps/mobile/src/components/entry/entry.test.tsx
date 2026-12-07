import NetInfo from '@react-native-community/netinfo';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactNative from 'react-native';
import { AccessibilityInfo, Linking } from 'react-native';
import Entry from '@/app/index';
import { registerBootstrapStep } from '@/lib/bootstrap';

jest.mock('expo-router', () => {
  const { Text } = jest.requireActual<typeof ReactNative>('react-native');
  return { Redirect: ({ href }: { href: string }) => <Text testID="redirect">{href}</Text> };
});
jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: {},
  NotificationFeedbackType: {},
  selectionAsync: jest.fn(() => Promise.resolve()),
}));

type NetState = Awaited<ReturnType<typeof NetInfo.refresh>>;
const network = (isConnected: boolean) =>
  ({ isConnected, isInternetReachable: isConnected }) as NetState;
const refresh = jest.mocked(NetInfo.refresh);

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});
afterEach(() => jest.restoreAllMocks());

describe('A0 entry', () => {
  it('shows the splash with the ring, the slogan and an accessible name while it starts', async () => {
    refresh.mockReturnValue(new Promise<NetState>(() => {}));
    await render(<Entry />);

    expect(screen.getByTestId('splash.root')).toBeOnTheScreen();
    expect(screen.getByTestId('splash.ring').props.accessibilityLabel).toBe('1minitman. Loading');
    expect(screen.getByTestId('splash.slogan')).toHaveTextContent("Don't waste my time.");
  });

  it('goes on to the first screen once the app has started', async () => {
    refresh.mockResolvedValue(network(true));
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('redirect')).toHaveTextContent('/specs'));
  });

  it('A0 with no network → A0·E → Try again → A0 → first screen', async () => {
    refresh.mockResolvedValue(network(false));
    await render(<Entry />);

    await waitFor(() => expect(screen.getByTestId('splash.offline')).toBeOnTheScreen());
    expect(screen.getByRole('header')).toHaveTextContent("You're offline");
    expect(
      screen.getByText(
        'We need a connection to find real people near you. Check your data or Wi-Fi, then try again.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByTestId('splash.root')).toBeNull();

    let comeBack: (state: NetState) => void = () => {};
    refresh.mockReturnValue(new Promise<NetState>((resolve) => (comeBack = resolve)));
    await fireEvent.press(screen.getByTestId('splash.offline.retry'));
    expect(screen.getByTestId('splash.root')).toBeOnTheScreen();

    comeBack(network(true));
    await waitFor(() => expect(screen.getByTestId('redirect')).toBeOnTheScreen());
  });

  it('opens the phone settings from the offline screen', async () => {
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    refresh.mockResolvedValue(network(false));
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('splash.offline')).toBeOnTheScreen());

    await fireEvent.press(screen.getByTestId('splash.offline.settings'));
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Open phone settings' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeOnTheScreen();
  });

  it('hands a start-up failure that is not about the connection to the error boundary', async () => {
    refresh.mockResolvedValue(network(true));
    const remove = registerBootstrapStep(() => Promise.reject(new TypeError('boom')));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(async () => {
        await render(<Entry />);
        await waitFor(() => expect(screen.getByTestId('redirect')).toBeOnTheScreen());
      }).rejects.toMatchObject({ reason: 'bad_response' });
    } finally {
      remove();
    }
  });
});

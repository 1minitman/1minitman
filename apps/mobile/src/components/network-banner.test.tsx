import NetInfo from '@react-native-community/netinfo';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as ReactNative from 'react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import { useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useNetworkStore } from '@/lib/network';
import { useBannerStore, type BannerState } from '@/lib/reconnect';
import { NetworkBanner } from './network-banner';

// The outbox reports through Sentry, whose module Jest cannot load.
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-router', () => ({ useSegments: jest.fn(() => ['(tabs)', 'specs']) }));
jest.mock('expo-status-bar', () => ({ StatusBar: jest.fn(() => null) }));
jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: {},
  NotificationFeedbackType: {},
  selectionAsync: jest.fn(() => Promise.resolve()),
}));

type NetState = Awaited<ReturnType<typeof NetInfo.refresh>>;
const refresh = jest.mocked(NetInfo.refresh);
const show = (banner: BannerState) => useBannerStore.setState({ banner });

beforeEach(() => {
  show({ status: 'hidden' });
  jest.mocked(useSegments).mockReturnValue(['(tabs)', 'specs'] as never);
});

describe('NetworkBanner (ES5)', () => {
  it('is not there while the connection is fine', async () => {
    await render(<NetworkBanner />);
    expect(screen.queryByTestId('offline')).toBeNull();
  });

  it('says the phone is offline, politely, with Retry', async () => {
    show({ status: 'offline' });
    await render(<NetworkBanner />);

    const banner = screen.getByTestId('offline');
    expect(banner.props.role).toBe('status');
    expect(banner.props.accessibilityLiveRegion).toBe('polite');
    expect(screen.getByTestId('offline.message')).toHaveTextContent(
      "You're offline. Showing saved specs; reactions send when you're back.",
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeOnTheScreen();
    // Light theme: the banner is Ink, so the status bar icons turn light to stay readable.
    expect(jest.mocked(StatusBar).mock.calls.at(-1)?.[0]).toEqual({ style: 'light' });
  });

  it('turns the status bar icons dark in the dark theme, where the offline banner is light', async () => {
    const scheme = jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark');
    show({ status: 'offline' });
    await render(<NetworkBanner />);

    expect(jest.mocked(StatusBar).mock.calls.at(-1)?.[0]).toEqual({ style: 'dark' });
    scheme.mockRestore();
  });

  it('Retry asks the phone again, says Trying… meanwhile, and ignores a second tap', async () => {
    let answer: (state: NetState) => void = () => {};
    refresh.mockReturnValue(new Promise<NetState>((resolve) => (answer = resolve)));
    show({ status: 'offline' });
    useNetworkStore.setState({ online: false });
    await render(<NetworkBanner />);

    await fireEvent.press(screen.getByTestId('offline.retry'));
    expect(screen.getByRole('button', { name: 'Trying…' })).toBeOnTheScreen();
    expect(screen.getByTestId('offline.retry').props.accessibilityState).toMatchObject({
      busy: true,
    });
    await fireEvent.press(screen.getByTestId('offline.retry'));
    expect(refresh).toHaveBeenCalledTimes(1);

    answer({ isConnected: true, isInternetReachable: true } as NetState);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeOnTheScreen());
    expect(useNetworkStore.getState().online).toBe(true);
  });

  it('goes back to Retry when the phone could not be asked', async () => {
    refresh.mockRejectedValue(new Error('no answer'));
    show({ status: 'offline' });
    await render(<NetworkBanner />);
    await fireEvent.press(screen.getByTestId('offline.retry'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeOnTheScreen());
  });

  it.each([
    [0, 'Back online.'],
    [1, 'Back online. 1 reaction sent.'],
    [3, 'Back online. 3 reactions sent.'],
  ])('back online with %i sent says "%s" and has no Retry', async (sent, text) => {
    show({ status: 'backOnline', sent });
    await render(<NetworkBanner />);
    expect(screen.getByTestId('offline.backOnline')).toHaveTextContent(text);
    expect(screen.queryByTestId('offline.retry')).toBeNull();
    expect(StatusBar).not.toHaveBeenCalled();
  });

  it('is announced on iOS, which has no live regions; Android reads the region itself', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation();
    const startedOn = Platform.OS;
    try {
      Platform.OS = 'ios';
      show({ status: 'offline' });
      const view = await render(<NetworkBanner />);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenLastCalledWith(
        "You're offline. Showing saved specs; reactions send when you're back.",
      );
      await act(() => show({ status: 'backOnline', sent: 2 }));
      expect(announce).toHaveBeenLastCalledWith('Back online. 2 reactions sent.');
      await act(() => show({ status: 'hidden' }));
      expect(announce).toHaveBeenCalledTimes(2);
      await view.unmount();

      Platform.OS = 'android';
      announce.mockClear();
      show({ status: 'offline' });
      await render(<NetworkBanner />);
      expect(announce).not.toHaveBeenCalled();
    } finally {
      Platform.OS = startedOn;
      announce.mockRestore();
    }
  });

  it('is not shown on the entry route, where A0·E is the whole screen', async () => {
    jest.mocked(useSegments).mockReturnValue([] as never);
    show({ status: 'offline' });
    await render(<NetworkBanner />);
    expect(screen.queryByTestId('offline')).toBeNull();
  });
});

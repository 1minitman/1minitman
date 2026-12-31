import NetInfo from '@react-native-community/netinfo';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactNative from 'react-native';
import { AccessibilityInfo, Linking, Platform } from 'react-native';
import Entry from '@/app/index';
import { AppError } from '@/lib/errors';
import { BOOTSTRAP_STEPS, type BootstrapStep } from '@/lib/bootstrap-steps';
import { reportError } from '@/lib/sentry';
import { useSessionStore } from '@/stores/session';
import { applyConfig, CONFIG_CACHE, useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { kv } from '@/lib/storage/kv';
import { SNOOZE_KEY, StartGated } from '@/lib/version-gate';
import { AUTH_LINKS } from '@/lib/auth/links';
import { hasStarted, keepPendingLink, resetColdStartForTest } from '@/lib/cold-start';

jest.mock('expo-router', () => {
  const { Text } = jest.requireActual<typeof ReactNative>('react-native');
  return { Redirect: ({ href }: { href: string }) => <Text testID="redirect">{href}</Text> };
});
// The real list is empty until MOD-02 adds its step; a test puts its own steps in.
jest.mock('@/lib/bootstrap-steps', () => ({ BOOTSTRAP_STEPS: [] }));
const mockSteps = BOOTSTRAP_STEPS as BootstrapStep[];
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: {},
  NotificationFeedbackType: {},
  selectionAsync: jest.fn(() => Promise.resolve()),
}));

type NetState = Awaited<ReturnType<typeof NetInfo.refresh>>;
const network = (isConnected: boolean) =>
  ({ isConnected, isInternetReachable: isConnected }) as NetState;
const refresh = jest.mocked(NetInfo.refresh);

const startedOn = Platform.OS;
/** The links as shipped; a test that changes them gets them back. */
const SHIPPED_LINKS = { ...AUTH_LINKS };
const setLinks = (links: typeof AUTH_LINKS) => {
  for (const key of Object.keys(AUTH_LINKS) as (keyof typeof AUTH_LINKS)[]) delete AUTH_LINKS[key];
  Object.assign(AUTH_LINKS, links);
};
beforeEach(() => {
  Platform.OS = startedOn;
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});
afterEach(() => {
  resetColdStartForTest();
  mockSteps.length = 0;
  kv.remove(SNOOZE_KEY);
  kv.remove(CONFIG_CACHE);
  useConfigStore.setState({ config: null, source: null, fetchedAt: null });
  useSessionStore.getState().clear();
  setLinks(SHIPPED_LINKS);
  jest.restoreAllMocks();
});

describe('A0 entry', () => {
  it('shows the splash with the ring, the slogan and an accessible name while it starts', async () => {
    let answer: (state: NetState) => void = () => {};
    refresh.mockReturnValue(new Promise<NetState>((resolve) => (answer = resolve)));
    await render(<Entry />);

    expect(screen.getByTestId('splash.root')).toBeOnTheScreen();
    expect(screen.getByTestId('splash.ring').props.accessibilityLabel).toBe('1minitman. Loading');
    expect(screen.getByTestId('splash.slogan')).toHaveTextContent("Don't waste my time.");

    // P-1227: the phone answers before the test ends, so the start-up's time limit is cleared.
    await act(async () => answer(network(false)));
    await waitFor(() => expect(screen.getByTestId('splash.offline')).toBeOnTheScreen());
  });

  it('keeps the tabs for a device with no session while the welcome flow leads nowhere', async () => {
    setLinks({});
    refresh.mockResolvedValue(network(true));
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('redirect')).toHaveTextContent('/specs'));
  });

  it('a signed-out start opens the welcome flow at A1, with the links as shipped (P-0658)', async () => {
    refresh.mockResolvedValue(network(true));
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('redirect')).toHaveTextContent('/welcome/1'));
  });

  it('goes on to home for a signed-in active member', async () => {
    useSessionStore.getState().setMember({
      id: '0190a000-0000-7000-8000-000000000216',
      status: 'active',
      onboarding_step: 10,
      onboarding_completed_at: '2026-12-01T00:00:00.000Z',
      locale: 'en',
    });
    refresh.mockResolvedValue(network(true));
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('redirect')).toHaveTextContent('/specs'));
  });

  it('a link that started the app continues there once the start-up has run (P-1045)', async () => {
    useSessionStore.getState().setMember({
      id: '0190a000-0000-7000-8000-000000000216',
      status: 'active',
      onboarding_step: 10,
      onboarding_completed_at: '2026-12-01T00:00:00.000Z',
      locale: 'en',
    });
    keepPendingLink('/billing/grace');
    refresh.mockResolvedValue(network(true));
    expect(hasStarted()).toBe(false);
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('redirect')).toHaveTextContent('/billing/grace'));
    expect(hasStarted()).toBe(true);
  });

  it('a signed-out start keeps the link for after the sign-in and opens the welcome flow (P-1045)', async () => {
    keepPendingLink('/billing/grace');
    refresh.mockResolvedValue(network(true));
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('redirect')).not.toHaveTextContent('/billing'));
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

  it('opens the network settings on Android, and the app page in Settings on iOS', async () => {
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    const sendIntent = jest.spyOn(Linking, 'sendIntent').mockResolvedValue();
    refresh.mockResolvedValue(network(false));
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('splash.offline')).toBeOnTheScreen());
    expect(screen.getByRole('button', { name: 'Open phone settings' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeOnTheScreen();

    Platform.OS = 'android';
    await fireEvent.press(screen.getByTestId('splash.offline.settings'));
    await waitFor(() =>
      expect(sendIntent).toHaveBeenCalledWith('android.settings.WIRELESS_SETTINGS'),
    );
    expect(openSettings).not.toHaveBeenCalled();

    sendIntent.mockRejectedValue(new Error('no such screen'));
    await fireEvent.press(screen.getByTestId('splash.offline.settings'));
    await waitFor(() => expect(openSettings).toHaveBeenCalledTimes(1));

    Platform.OS = 'ios';
    await fireEvent.press(screen.getByTestId('splash.offline.settings'));
    await waitFor(() => expect(openSettings).toHaveBeenCalledTimes(2));
    expect(sendIntent).toHaveBeenCalledTimes(2);
  });

  it('stays on A0·E, without an error, when the phone cannot open any settings page', async () => {
    const openSettings = jest
      .spyOn(Linking, 'openSettings')
      .mockRejectedValue(new Error('not allowed'));
    refresh.mockResolvedValue(network(false));
    await render(<Entry />);
    await waitFor(() => expect(screen.getByTestId('splash.offline')).toBeOnTheScreen());

    Platform.OS = 'ios';
    await fireEvent.press(screen.getByTestId('splash.offline.settings'));

    // Once for the press, once more as the fallback; the second failure is swallowed.
    await waitFor(() => expect(openSettings).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('splash.offline')).toBeOnTheScreen();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('shows the start-up error with its reference and Try again when a step fails for another reason', async () => {
    refresh.mockResolvedValue(network(true));
    const failure = new AppError({
      reason: 'internal',
      status: 500,
      requestId: 'req_12345678',
      retry: 'backoff',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: null,
    });
    const run = jest.fn<Promise<void>, [AbortSignal]>(() => Promise.reject(failure));
    mockSteps.push({ name: 'test', run });
    await render(<Entry />);

    await waitFor(() => expect(screen.getByTestId('splash.failed')).toBeOnTheScreen());
    expect(screen.getByTestId('splash.failed.message')).toHaveTextContent(
      'We hit a problem on our side. Try again, or contact support and quote reference req_12345678.',
    );
    expect(screen.getByTestId('splash.failed.reference')).toHaveTextContent('req_12345678');
    expect(screen.getByTestId('splash.failed.reference').props.selectable).toBe(true);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('redirect')).toBeNull();

    run.mockResolvedValue();
    await fireEvent.press(screen.getByTestId('splash.failed.retry'));
    await waitFor(() => expect(screen.getByTestId('redirect')).toBeOnTheScreen());
  });

  it('shows the start-up error without a reference line when there is none', async () => {
    refresh.mockResolvedValue(network(true));
    mockSteps.push({ name: 'test', run: () => Promise.reject(new TypeError('boom')) });
    await render(<Entry />);

    await waitFor(() => expect(screen.getByTestId('splash.failed')).toBeOnTheScreen());
    expect(screen.queryByTestId('splash.failed.reference')).toBeNull();
    // P-1335 (TRX-1109): the words that name no reference, not "quote reference –".
    expect(screen.getByTestId('splash.failed.message')).toHaveTextContent(
      "We got an answer we didn't expect. Try again, or contact support.",
    );
  });
});

describe('A0 and OB1 (P-0719)', () => {
  const UPDATE = CONFIG().update;
  const configStepWith = (config: ReturnType<typeof CONFIG>, gated: boolean): BootstrapStep => ({
    name: 'config',
    run: async () => {
      applyConfig(config, 'network');
      if (gated) throw new StartGated();
    },
  });

  it('a required update stops the start: OB1, and no first screen', async () => {
    refresh.mockResolvedValue(network(true));
    const required = CONFIG({
      update: { ...UPDATE, state: 'required', store_url: 'https://apps.example.test/1minitman' },
    });
    mockSteps.push(configStepWith(required, true));
    await render(<Entry />);
    expect(await screen.findByTestId('screen.OB1.required')).toBeOnTheScreen();
    expect(screen.queryByTestId('redirect')).toBeNull();
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await fireEvent.press(screen.getByTestId('ob1.update'));
    expect(open).toHaveBeenCalledWith('https://apps.example.test/1minitman');
  });

  it('a recommended update is offered once; "Not now" snoozes it and goes on', async () => {
    refresh.mockResolvedValue(network(true));
    const recommended = CONFIG({ update: { ...UPDATE, state: 'recommended', latest: '0.2.0' } });
    mockSteps.push(configStepWith(recommended, false));
    await render(<Entry />);
    expect(await screen.findByTestId('screen.OB1.recommended')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('ob1.notNow'));
    expect(await screen.findByTestId('redirect')).toBeOnTheScreen();
    expect(kv.get(SNOOZE_KEY)).toMatchObject({ latest: '0.2.0' });
    // Snoozed: the next launch goes straight on.
    await screen.unmount();
    await render(<Entry />);
    expect(await screen.findByTestId('redirect')).toBeOnTheScreen();
    expect(screen.queryByTestId('screen.OB1.recommended')).toBeNull();
  });
});

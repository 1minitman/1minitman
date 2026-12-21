import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Linking, Platform } from 'react-native';
import { applyConfig, useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { Maintenance, OsUnsupported, UpdateRequired } from './ob1-screen';
import { ReadOnlyGate, VersionGate } from './version-gate';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
const mockRouter = { replace: jest.fn() };
let mockPath = '/specs';
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  usePathname: () => mockPath,
}));
const mockRecheck = jest.fn();
jest.mock('@/lib/config', () => ({
  ...jest.requireActual('@/lib/config'),
  recheckConfig: () => mockRecheck(),
}));

// OB1's screens and the gate over the app (MOD-02-MOB-02, P-0719).

const UPDATE = CONFIG().update;
const WINDOW = {
  active: true as const,
  kind: 'maintenance' as const,
  read_only: false,
  message_key: 'not.a.published.key',
  until: '2026-12-20T01:30:00Z',
  status_page_url: 'https://status.example.test/now',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPath = '/specs';
  useConfigStore.setState({ config: null, source: null, fetchedAt: null });
});

describe('OB1 update states (P-0719)', () => {
  test('required with a store link, the download size and known release notes', async () => {
    await render(
      <UpdateRequired
        update={{
          ...UPDATE,
          state: 'required',
          store_url: 'https://apps.example.test/1minitman',
          download_mb: 41.6,
          release_notes_key: 'ob1.recommended.body',
        }}
      />,
    );
    expect(screen.getByText('Time to update')).toBeOnTheScreen();
    expect(screen.getByTestId('ob1.download')).toHaveTextContent('Download size: 42 MB');
    expect(screen.getByTestId('ob1.notes')).toHaveTextContent(/latest fixes/);
    expect(screen.getByTestId('ob1.update')).toBeOnTheScreen();
  });

  test('required with no store link: text only, no button (GAP-MOD02-147); unknown notes hidden', async () => {
    await render(
      <UpdateRequired
        update={{ ...UPDATE, state: 'required', store_url: null, release_notes_key: 'nope.key' }}
      />,
    );
    expect(screen.queryByTestId('ob1.update')).toBeNull();
    expect(
      screen.getByText('Update 1minitman from your app store to keep going.'),
    ).toBeOnTheScreen();
    expect(screen.queryByTestId('ob1.notes')).toBeNull();
  });

  test('an OS too old names the version for this platform, and offers nothing to press', async () => {
    const was = Platform.OS;
    Platform.OS = 'android';
    await render(
      <OsUnsupported update={{ ...UPDATE, state: 'os_unsupported', min_os_version: '29' }} />,
    );
    expect(screen.getByTestId('ob1.os.body')).toHaveTextContent(
      /Android \(API level 29\) or later/,
    );
    expect(screen.queryByTestId('ob1.update')).toBeNull();
    Platform.OS = was;
  });
});

describe('OB1 maintenance (P-0719)', () => {
  test('an unknown message key reads the general line; the end time and the status host show', async () => {
    await render(<Maintenance maintenance={WINDOW} check={jest.fn()} onCleared={jest.fn()} />);
    expect(screen.getByTestId('ob1.maintenance.body')).toHaveTextContent(/planned work/);
    expect(screen.getByTestId('ob1.until')).toHaveTextContent(/^Expected back by \d\d:\d\d/);
    expect(screen.getByTestId('ob1.status')).toHaveTextContent(
      'Status updates at status.example.test',
    );
  });

  test('the status page opens only for https; otherwise it is plain text', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const first = await render(
      <Maintenance maintenance={WINDOW} check={jest.fn()} onCleared={jest.fn()} />,
    );
    expect(screen.getByTestId('ob1.status').props.accessibilityRole).toBe('link');
    await fireEvent.press(screen.getByTestId('ob1.status'));
    expect(open).toHaveBeenCalledWith('https://status.example.test/now');
    await first.unmount();

    open.mockClear();
    await render(
      <Maintenance
        maintenance={{ ...WINDOW, status_page_url: 'http://status.example.test/now' }}
        check={jest.fn()}
        onCleared={jest.fn()}
      />,
    );
    expect(screen.getByTestId('ob1.status').props.accessibilityRole).toBe('text');
    expect(screen.getByTestId('ob1.status').props.onPress).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  test('a check that fails counts as still in maintenance', async () => {
    const check = jest.fn(async () => Promise.reject(new Error('offline')));
    const onCleared = jest.fn();
    await render(<Maintenance maintenance={WINDOW} check={check} onCleared={onCleared} />);
    await fireEvent.press(screen.getByTestId('ob1.retry'));
    expect(onCleared).not.toHaveBeenCalled();
    expect(screen.getByTestId('ob1.checks')).toHaveTextContent(/checked 1x/);
  });
});

describe('OB1 over the app (P-0719)', () => {
  test('a refresh that turns maintenance on covers the app; when it is over, A0 again', async () => {
    await render(<VersionGate />);
    expect(screen.queryByTestId('ob1.overlay')).toBeNull();
    await act(async () => applyConfig(CONFIG({ maintenance: WINDOW }), 'network'));
    expect(screen.getByTestId('ob1.overlay')).toBeOnTheScreen();
    mockRecheck.mockResolvedValueOnce(true);
    await fireEvent.press(screen.getByTestId('ob1.retry'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  test('A0 shows OB1 itself: no overlay on the entry route', async () => {
    mockPath = '/';
    applyConfig(CONFIG({ update: { ...UPDATE, state: 'required' } }), 'network');
    await render(<VersionGate />);
    expect(screen.queryByTestId('ob1.overlay')).toBeNull();
  });

  test('a read-only window is a banner, never a block', async () => {
    applyConfig(CONFIG({ maintenance: { ...WINDOW, read_only: true } }), 'network');
    await render(
      <>
        <ReadOnlyGate />
        <VersionGate />
      </>,
    );
    expect(screen.getByTestId('ob1.readOnly')).toBeOnTheScreen();
    expect(screen.queryByTestId('ob1.overlay')).toBeNull();
  });
});

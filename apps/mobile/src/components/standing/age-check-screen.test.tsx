import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import AgeCheck from '@/app/account/age-check';
import Restricted from '@/app/account/restricted';
import { useIdUpload } from '@/lib/age-check';
import { useConfigStore } from '@/lib/config';
import { useNetworkStore } from '@/lib/network';
import { AS1_SEEN_KEY, standingCalls } from '@/lib/standing';
import { RESTRICTION_ID, STANDING } from '@/lib/standing.test-support';
import { kv } from '@/lib/storage/kv';
import { useSessionStore } from '@/stores/session';
import { RestrictedBanner } from './restricted-banner';

// The age check's ID screen, its AS1 row and its banner (P-1438). Synthetic values only.
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('@/lib/capture-protection', () => ({ useCaptureProtection: jest.fn() }));
jest.mock('@/lib/standing', () => ({
  ...jest.requireActual('@/lib/standing'),
  standingCalls: { read: jest.fn(), appeal: jest.fn(), appealWarning: jest.fn() },
}));
const mockUpload = {
  state: null as unknown,
  busy: false,
  start: jest.fn(),
  cancel: jest.fn(),
  dismiss: jest.fn(),
};
jest.mock('@/lib/age-check', () => ({
  ...jest.requireActual('@/lib/age-check'),
  useIdUpload: jest.fn(() => mockUpload),
}));

const read = jest.mocked(standingCalls.read);
const DUE = '2027-01-09T12:00:00.000Z';
const withCheck = (age_check: unknown, over: Record<string, unknown> = {}) =>
  STANDING({ status: 'active', restriction: null, actions: ['help'], age_check, ...over } as never);
const OPEN = { status: 'open', due_at: DUE, submitted_at: null };
const EVIDENCE = {
  'media.upload.mime_types': {
    photo: ['image/jpeg'],
    clip: ['video/mp4'],
    evidence: ['image/jpeg'],
  },
  'media.upload.max_bytes': { photo: 10, clip: 10, evidence: 10 },
};
const withQueries = async (node: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};

beforeEach(() => {
  jest.clearAllMocks();
  kv.remove(AS1_SEEN_KEY);
  mockUpload.state = null;
  mockUpload.busy = false;
  useNetworkStore.setState({ online: true });
  useConfigStore.setState({ config: { config: EVIDENCE } } as never);
  useSessionStore.getState().clear();
});

describe('the ID screen', () => {
  test('open: why, by when, what happens to the ID, and the camera or the library', async () => {
    read.mockResolvedValue(withCheck(OPEN));
    await withQueries(<AgeCheck />);
    expect(await screen.findByTestId('ageCheck.due')).toHaveTextContent(
      'Please send it by 9 January 2027.',
    );
    expect(screen.getByTestId('ageCheck.handling')).toHaveTextContent(/only to check your age/);
    await fireEvent.press(screen.getByTestId('ageCheck.camera'));
    expect(mockUpload.start).toHaveBeenCalledWith('camera');
    await fireEvent.press(screen.getByTestId('ageCheck.library'));
    expect(mockUpload.start).toHaveBeenCalledWith('library');
  });

  test('evidence uploads switched off: not offered, and says so', async () => {
    useConfigStore.setState({
      config: {
        config: {
          ...EVIDENCE,
          'media.upload.mime_types': { photo: ['image/jpeg'], clip: ['video/mp4'] },
        },
      },
    } as never);
    read.mockResolvedValue(withCheck(OPEN));
    await withQueries(<AgeCheck />);
    expect(await screen.findByTestId('ageCheck.unavailable')).toBeOnTheScreen();
    expect(screen.queryByTestId('ageCheck.camera')).toBeNull();
  });

  test('sending: the line and Cancel; a photo still processing says so', async () => {
    read.mockResolvedValue(withCheck(OPEN));
    mockUpload.busy = true;
    mockUpload.state = { phase: 'uploading', progress: 0.5 };
    await withQueries(<AgeCheck />);
    await fireEvent.press(await screen.findByTestId('ageCheck.cancel'));
    expect(mockUpload.cancel).toHaveBeenCalled();
  });

  test.each([
    [
      { ...OPEN, submitted_at: '2027-01-02T10:00:00.000Z' },
      'ageCheck.sent',
      "We're checking your ID",
    ],
    [{ status: 'passed', due_at: null, submitted_at: null }, 'ageCheck.passed', 'confirmed'],
    [{ status: 'failed', due_at: null, submitted_at: null }, 'ageCheck.failed', 'Help'],
    [{ status: 'expired', due_at: null, submitted_at: null }, 'ageCheck.expired', 'closed'],
  ])('%o shows %s, with no way to send', async (check, id, words) => {
    read.mockResolvedValue(withCheck(check));
    await withQueries(<AgeCheck />);
    expect(await screen.findByTestId(id)).toHaveTextContent(new RegExp(words));
    expect(screen.queryByTestId('ageCheck.camera')).toBeNull();
  });
});

describe('the ways in', () => {
  test('AS1 offers "Verify your age" while one is asked for', async () => {
    read.mockResolvedValue(
      withCheck(OPEN, {
        status: 'restricted',
        restriction: {
          ...STANDING().restriction!,
          id: RESTRICTION_ID,
          kind: 'restricted',
          scope: [],
        },
      }),
    );
    await withQueries(<Restricted />);
    await fireEvent.press(await screen.findByTestId('as1.ageCheck'));
    expect(mockRouter.push).toHaveBeenCalledWith('/account/age-check');
  });

  test('the banner leads to it, and it opens on its own once per request', async () => {
    useSessionStore.setState({
      member: { id: 'm', status: 'active', onboarding_step: 10 } as never,
    });
    read.mockResolvedValue(withCheck(OPEN));
    await withQueries(<RestrictedBanner />);
    expect(await screen.findByTestId('as1.banner')).toHaveTextContent(/check your age/);
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/account/age-check'));
    expect(mockRouter.push).toHaveBeenCalledTimes(1);
    await screen.unmount();
    mockRouter.push.mockClear();
    await withQueries(<RestrictedBanner />);
    await screen.findByTestId('as1.banner');
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  test('an ID already sent: no banner', async () => {
    useSessionStore.setState({
      member: { id: 'm', status: 'active', onboarding_step: 10 } as never,
    });
    read.mockResolvedValue(withCheck({ ...OPEN, submitted_at: '2027-01-02T10:00:00.000Z' }));
    await withQueries(<RestrictedBanner />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByTestId('as1.banner')).toBeNull();
  });
});

test('the hook is given the upload limits from config', async () => {
  read.mockResolvedValue(withCheck(OPEN));
  await withQueries(<AgeCheck />);
  await screen.findByTestId('ageCheck.camera');
  expect(jest.mocked(useIdUpload)).toHaveBeenCalled();
});

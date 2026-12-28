import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import Suspended from '@/app/(blocked)/suspended';
import { session } from '@/lib/auth/session';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { standingCalls } from '@/lib/standing';
import { RESTRICTION_ID, STANDING } from '@/lib/standing.test-support';

// H6 (MOD-05-MOB-01, P-0715) against a stand-in API and router.
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({
  session: { signOut: jest.fn(() => Promise.resolve()) },
  unsignedApi: { GET: jest.fn() },
}));
jest.mock('@/lib/data-export', () => ({
  ...jest.requireActual('@/lib/data-export'),
  dataExportCalls: {
    latest: jest.fn(async () => null),
    request: jest.fn(),
    downloadLink: jest.fn(),
  },
}));
jest.mock('@/lib/standing', () => ({
  ...jest.requireActual('@/lib/standing'),
  standingCalls: { read: jest.fn(), appeal: jest.fn() },
}));

const read = jest.mocked(standingCalls.read);
const appeal = jest.mocked(standingCalls.appeal);
const refusal = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  } as never);

const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <Suspended />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  useNetworkStore.setState({ online: true });
  useConfigStore.setState({ config: CONFIG({ contacts: { help: 'help@example.test' } }) });
});

describe('H6 Help (P-0785)', () => {
  test('Help opens H1 when the server lists it; not listed, no button', async () => {
    read.mockResolvedValue(STANDING());
    await open();
    await fireEvent.press(await screen.findByTestId('h6.help'));
    expect(mockRouter.push).toHaveBeenCalledWith('/help');
    await screen.unmount();
    read.mockResolvedValue(STANDING({ actions: ['sign_out'] }));
    await open();
    expect(await screen.findByTestId('h6.signOut')).toBeOnTheScreen();
    expect(screen.queryByTestId('h6.help')).toBeNull();
  });
});

describe('H6 (P-0715)', () => {
  test('a temporary suspension: title, the general line, the end date, the actions', async () => {
    read.mockResolvedValue(STANDING());
    await open();
    expect(await screen.findByText('Your account is suspended')).toBeOnTheScreen();
    expect(screen.getByTestId('h6.body')).toHaveTextContent(/Community Guidelines/);
    expect(screen.getByTestId('h6.until')).toHaveTextContent('Until 28 December 2026');
    expect(screen.getByTestId('h6.appeal')).toBeOnTheScreen();
    expect(await screen.findByTestId('h6.export.panel')).toBeOnTheScreen();
    expect(screen.getByTestId('h6.signOut')).toBeOnTheScreen();
  });

  test("a sanction's own message shows when this build knows the key; a ban has no end line", async () => {
    read.mockResolvedValue(
      STANDING({
        status: 'banned',
        restriction: {
          ...STANDING().restriction!,
          kind: 'banned',
          ends_at: null,
          message_key: 'sanction.minor',
        },
      }),
    );
    await open();
    expect(await screen.findByText('Your account has been closed')).toBeOnTheScreen();
    expect(screen.getByTestId('h6.body')).toHaveTextContent(/only for people aged 18/);
    expect(screen.queryByTestId('h6.until')).toBeNull();
  });

  test('a permanent suspension says it has no end date', async () => {
    read.mockResolvedValue(
      STANDING({ restriction: { ...STANDING().restriction!, ends_at: null } }),
    );
    await open();
    expect(await screen.findByTestId('h6.until')).toHaveTextContent(
      'This suspension has no end date.',
    );
  });

  test('appeal: the form, the 1500 limit, then the sent line with the reference', async () => {
    read.mockResolvedValue(STANDING());
    appeal.mockResolvedValue({ public_ref: 'A-12', status: 'submitted' });
    await open();
    await fireEvent.press(await screen.findByTestId('h6.appeal'));
    expect(screen.getByTestId('h6.appeal.form.send').props.accessibilityState?.disabled).toBe(true);
    await fireEvent.changeText(screen.getByTestId('h6.appeal.form.text'), 'x'.repeat(1501));
    expect(screen.getByTestId('h6.appeal.form.count')).toHaveTextContent('1501 / 1500');
    expect(screen.getByTestId('h6.appeal.form.send').props.accessibilityState?.disabled).toBe(true);
    await fireEvent.changeText(screen.getByTestId('h6.appeal.form.text'), '  It was not me.  ');
    await fireEvent.press(screen.getByTestId('h6.appeal.form.send'));
    expect(appeal).toHaveBeenCalledWith(RESTRICTION_ID, 'It was not me.', expect.any(String));
    expect(await screen.findByTestId('h6.appeal.status')).toHaveTextContent(
      "Appeal sent. Your reference is A-12. We'll reply within 48 hours.",
    );
  });

  test('a refused appeal says why and keeps the form', async () => {
    read.mockResolvedValue(STANDING());
    appeal.mockRejectedValue(refusal('dependency_unavailable', 503));
    await open();
    await fireEvent.press(await screen.findByTestId('h6.appeal'));
    await fireEvent.changeText(screen.getByTestId('h6.appeal.form.text'), 'My side');
    await fireEvent.press(screen.getByTestId('h6.appeal.form.send'));
    expect(await screen.findByTestId('h6.appeal.form.error')).toBeOnTheScreen();
    expect(screen.getByTestId('h6.appeal.form')).toBeOnTheScreen();
  });

  test('410 window_closed (P-1028, TRX-804, M12): the status is read again, the form closes, appeal copy', async () => {
    read.mockResolvedValue(STANDING());
    appeal.mockRejectedValue(refusal('window_closed', 410));
    await open();
    await fireEvent.press(await screen.findByTestId('h6.appeal'));
    await fireEvent.changeText(screen.getByTestId('h6.appeal.form.text'), 'My side');
    read.mockResolvedValue(STANDING({ can_appeal: true }));
    const reads = read.mock.calls.length;
    await fireEvent.press(screen.getByTestId('h6.appeal.form.send'));
    expect(await screen.findByTestId('h6.appeal.ended')).toHaveTextContent(
      'The time to appeal this decision has passed.',
    );
    expect(screen.queryByTestId('h6.appeal.form')).toBeNull();
    expect(screen.queryByTestId('h6.appeal')).toBeNull();
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
  });

  test('409 already_requested (P-1028, TRX-804, M12): the re-read appeal shows where it stands', async () => {
    read.mockResolvedValue(STANDING());
    appeal.mockRejectedValue(refusal('already_requested', 409));
    await open();
    await fireEvent.press(await screen.findByTestId('h6.appeal'));
    await fireEvent.changeText(screen.getByTestId('h6.appeal.form.text'), 'My side');
    read.mockResolvedValue(
      STANDING({ appeal: { public_ref: 'A-7', status: 'submitted' }, can_appeal: false }),
    );
    await fireEvent.press(screen.getByTestId('h6.appeal.form.send'));
    expect(await screen.findByTestId('h6.appeal.status')).toHaveTextContent(/reference A-7/);
    expect(screen.queryByTestId('h6.appeal.form')).toBeNull();
  });

  test('an appeal already made shows where it stands; a closed window says so', async () => {
    read.mockResolvedValue(
      STANDING({ appeal: { public_ref: 'A-9', status: 'in_review' }, can_appeal: false }),
    );
    await open();
    expect(await screen.findByTestId('h6.appeal.status')).toHaveTextContent(
      "We're reviewing your appeal (reference A-9).",
    );
    expect(screen.queryByTestId('h6.appeal')).toBeNull();
  });

  test('the window closed: no appeal button', async () => {
    read.mockResolvedValue(STANDING({ can_appeal: false }));
    await open();
    expect(await screen.findByTestId('h6.appeal.closed')).toBeOnTheScreen();
    expect(screen.queryByTestId('h6.appeal')).toBeNull();
  });

  test('"Download my data" is the export panel, only when the server lists it (P-0728)', async () => {
    read.mockResolvedValue(STANDING());
    await open();
    expect(await screen.findByTestId('h6.export.panel')).toBeOnTheScreen();
    expect(await screen.findByTestId('h6.export.request')).toBeOnTheScreen();
    await screen.unmount();
    read.mockResolvedValue(STANDING({ actions: ['help', 'sign_out'] }));
    await open();
    expect(await screen.findByTestId('h6.signOut')).toBeOnTheScreen();
    expect(screen.queryByTestId('h6.export.panel')).toBeNull();
  });

  test('signing out ends the session and goes back to the entry', async () => {
    read.mockResolvedValue(STANDING());
    await open();
    await fireEvent.press(await screen.findByTestId('h6.signOut'));
    expect(session.signOut).toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  test('when the sanction is over, the app starts again from the entry', async () => {
    read.mockResolvedValue(STANDING({ status: 'active', restriction: null }));
    await open();
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'));
  });

  test('a failed read offers to try again or sign out, never a dead end', async () => {
    read.mockRejectedValue(refusal('internal', 500));
    await open();
    expect(await screen.findByTestId('h6.error')).toBeOnTheScreen();
    expect(screen.getByTestId('h6.retry')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('h6.signOut'));
    expect(session.signOut).toHaveBeenCalled();
  });

  test('offline: nothing can be sent', async () => {
    useNetworkStore.setState({ online: false });
    read.mockResolvedValue(STANDING());
    await open();
    expect((await screen.findByTestId('h6.appeal')).props.accessibilityState?.disabled).toBe(true);
  });
});

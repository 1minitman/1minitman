import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactNative from 'react-native';
import BlockedLayout from '@/app/(blocked)/_layout';
import Restricted from '@/app/account/restricted';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { AS1_SEEN_KEY, standingCalls } from '@/lib/standing';
import { RESTRICTION_ID, STANDING } from '@/lib/standing.test-support';
import { kv } from '@/lib/storage/kv';
import { useSessionStore } from '@/stores/session';
import { RestrictedBanner } from './restricted-banner';

// AS1, the restricted banner and H6's group (MOD-05-MOB-01, P-0715).
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => {
  const { Text } = jest.requireActual<typeof ReactNative>('react-native');
  return {
    useRouter: () => mockRouter,
    Redirect: ({ href }: { href: string }) => <Text testID="redirect">{href}</Text>,
    Stack: () => <Text testID="blocked.stack">stack</Text>,
  };
});
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('@/lib/standing', () => ({
  ...jest.requireActual('@/lib/standing'),
  standingCalls: { read: jest.fn(), appeal: jest.fn(), appealWarning: jest.fn() },
}));

const read = jest.mocked(standingCalls.read);
const appeal = jest.mocked(standingCalls.appeal);
const appealWarning = jest.mocked(standingCalls.appealWarning);
const RESTRICTED = STANDING({
  status: 'restricted',
  restriction: {
    ...STANDING().restriction!,
    kind: 'restricted',
    scope: ['direct_specs', 'discovery'],
  },
  actions: ['appeal', 'help'],
});
const ACTIVE = (over: Partial<Parameters<typeof STANDING>[0]> = {}) =>
  STANDING({ status: 'active', restriction: null, appeal: null, actions: ['help'], ...over });
const withQueries = async (node: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};
const member = (status: string) =>
  useSessionStore.setState({ member: { id: 'm', status, onboarding_step: 10 } as never });

beforeEach(() => {
  jest.clearAllMocks();
  kv.remove(AS1_SEEN_KEY);
  useNetworkStore.setState({ online: true });
  useSessionStore.getState().clear();
});

describe('AS1 (P-0715)', () => {
  test('under review: what is limited, and the optional side, sent once', async () => {
    read.mockResolvedValue(RESTRICTED);
    appeal.mockResolvedValue({ public_ref: 'A-3', status: 'submitted' });
    await withQueries(<Restricted />);
    expect(await screen.findByTestId('as1.stage')).toHaveTextContent('Under review');
    expect(screen.getByTestId('as1.scope.direct_specs')).toHaveTextContent(/Send Direct Specs/);
    expect(screen.getByTestId('as1.scope.discovery')).toHaveTextContent(/Appear in discovery/);
    await fireEvent.changeText(screen.getByTestId('as1.side.text'), 'Context for the team');
    await fireEvent.press(screen.getByTestId('as1.side.send'));
    expect(appeal).toHaveBeenCalledWith(RESTRICTION_ID, 'Context for the team', expect.any(String));
    expect(await screen.findByTestId('as1.sent')).toHaveTextContent(/reference is A-3/);
  });

  test('409 already_requested (P-1028, TRX-804, M12): the status is read again, the form closes, appeal copy', async () => {
    read.mockResolvedValue(RESTRICTED);
    appeal.mockRejectedValue(
      new AppError({
        reason: 'already_requested',
        status: 409,
        requestId: 'req-1',
        retry: 'never',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await withQueries(<Restricted />);
    await fireEvent.changeText(await screen.findByTestId('as1.side.text'), 'Context');
    const reads = read.mock.calls.length;
    await fireEvent.press(screen.getByTestId('as1.side.send'));
    expect(await screen.findByTestId('as1.side.ended')).toHaveTextContent(
      "You've already appealed this decision.",
    );
    expect(screen.queryByTestId('as1.side')).toBeNull();
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
  });

  test('your side sent: the stage and the reference, no form', async () => {
    read.mockResolvedValue({ ...RESTRICTED, appeal: { public_ref: 'A-4', status: 'submitted' } });
    await withQueries(<Restricted />);
    expect(await screen.findByTestId('as1.stage')).toHaveTextContent('Your side sent');
    expect(screen.queryByTestId('as1.side')).toBeNull();
  });

  test('cleared: back to normal, with the days credited back', async () => {
    read.mockResolvedValue(STANDING({ status: 'active', restriction: null, credited_days: 5 }));
    await withQueries(<Restricted />);
    expect(await screen.findByTestId('as1.stage')).toHaveTextContent('Cleared');
    expect(screen.getByTestId('as1.credit')).toHaveTextContent(/We've added 5 days back/);
  });
});

describe('the restricted banner (P-0715)', () => {
  test('a restricted member sees it; AS1 opens on its own once per restriction', async () => {
    member('restricted');
    read.mockResolvedValue(RESTRICTED);
    await withQueries(<RestrictedBanner />);
    expect(await screen.findByTestId('as1.banner')).toBeOnTheScreen();
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/account/restricted'));
    await screen.unmount();
    mockRouter.push.mockClear();
    await withQueries(<RestrictedBanner />);
    expect(await screen.findByTestId('as1.banner')).toBeOnTheScreen();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(mockRouter.push).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('as1.banner'));
    expect(mockRouter.push).toHaveBeenCalledWith('/account/restricted');
  });

  test('once per restriction, after the answer has rendered; a new restriction opens it again (P-0783)', async () => {
    member('restricted');
    /** Mounts the banner and lets the read's answer render and its effect run. */
    const mountSettled = async () => {
      await withQueries(<RestrictedBanner />);
      await waitFor(() => expect(read).toHaveBeenCalled());
      for (let n = 0; n < 3; n += 1) {
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      }
    };
    read.mockResolvedValue(RESTRICTED);
    await mountSettled();
    expect(mockRouter.push).toHaveBeenCalledTimes(1);
    await screen.unmount();
    // The same restriction again: AS1 stays shut.
    mockRouter.push.mockClear();
    read.mockClear();
    await mountSettled();
    expect(mockRouter.push).not.toHaveBeenCalled();
    await screen.unmount();
    // The control: the same wait is long enough, as a new restriction opens AS1.
    read.mockClear();
    read.mockResolvedValue(
      STANDING({
        ...RESTRICTED,
        restriction: { ...RESTRICTED.restriction!, id: '0190f0f0-0000-7000-8000-0000000000f2' },
      }),
    );
    await mountSettled();
    expect(mockRouter.push).toHaveBeenCalledWith('/account/restricted');
  });

  test('an active member with no warning to appeal sees no banner (P-1437: their status is read)', async () => {
    member('active');
    read.mockResolvedValue(ACTIVE());
    await withQueries(<RestrictedBanner />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByTestId('as1.banner')).toBeNull();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  test('an onboarding member is not read', async () => {
    member('onboarding');
    await withQueries(<RestrictedBanner />);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('warnings (P-1437, GAP-MOD09-03)', () => {
  const W1 = '0190f0f0-0000-7000-8000-0000000000a1';
  const W2 = '0190f0f0-0000-7000-8000-0000000000a2';
  const warning = (over: Record<string, unknown> = {}) => ({
    id: W1,
    created_at: '2026-12-20T10:00:00.000Z',
    message_key: null,
    appeal: null,
    can_appeal: true,
    appeal_until: '2099-01-10T00:00:00.000Z',
    ...over,
  });

  test('an active member with a warning: AS1 is about the warning, with the general line and its appeal', async () => {
    read.mockResolvedValue(ACTIVE({ warnings: [warning()] as never }));
    appealWarning.mockResolvedValue({ public_ref: 'A-9', status: 'submitted' });
    await withQueries(<Restricted />);
    expect(await screen.findByText('A warning on your account')).toBeOnTheScreen();
    expect(screen.queryByTestId('as1.stage')).toBeNull();
    expect(screen.getByTestId(`as1.warning.${W1}`)).toHaveTextContent(/Community Guidelines/);
    await fireEvent.press(screen.getByTestId(`as1.warning.appeal.${W1}`));
    await fireEvent.changeText(
      screen.getByTestId(`as1.warning.form.${W1}.text`),
      'It was a mistake',
    );
    await fireEvent.press(screen.getByTestId(`as1.warning.form.${W1}.send`));
    await waitFor(() =>
      expect(appealWarning).toHaveBeenCalledWith(W1, 'It was a mistake', expect.any(String)),
    );
    expect(await screen.findByTestId(`as1.warning.appealed.${W1}`)).toHaveTextContent(/A-9/);
  });

  test("a warning never shows the reason's shared key; a warning key it knows, when sent, is shown (P-1483)", async () => {
    read.mockResolvedValue(
      ACTIVE({
        warnings: [
          warning({ message_key: 'sanction.minor' }),
          warning({
            id: W2,
            message_key: 'sanction.minor',
            member_warning_key: 'as1.warnings.title',
          }),
        ] as never,
      }),
    );
    await withQueries(<Restricted />);
    expect(await screen.findByTestId(`as1.warning.${W1}`)).toHaveTextContent(
      /Community Guidelines/,
    );
    expect(screen.getByTestId(`as1.warning.${W1}`)).not.toHaveTextContent(
      /only for people aged 18/,
    );
    expect(screen.getByTestId(`as1.warning.${W2}`)).toHaveTextContent(/^Warnings/);
  });

  test('an appealed warning shows its status; one past its window says so and offers nothing', async () => {
    read.mockResolvedValue(
      ACTIVE({
        warnings: [
          warning({ appeal: { public_ref: 'A-1', status: 'in_review' }, can_appeal: false }),
          warning({ id: W2, can_appeal: false, appeal_until: '2026-12-01T00:00:00.000Z' }),
        ] as never,
      }),
    );
    await withQueries(<Restricted />);
    expect(await screen.findByTestId(`as1.warning.appealed.${W1}`)).toHaveTextContent(
      "We're reviewing your appeal (reference A-1).",
    );
    expect(screen.getByTestId(`as1.warning.closed.${W2}`)).toBeOnTheScreen();
    expect(screen.queryByTestId(`as1.warning.appeal.${W2}`)).toBeNull();
  });

  test('a restricted member with a warning keeps the review and sees the warning too', async () => {
    read.mockResolvedValue(STANDING({ ...RESTRICTED, warnings: [warning()] as never }));
    await withQueries(<Restricted />);
    expect(await screen.findByTestId('as1.stage')).toBeOnTheScreen();
    expect(screen.getByTestId(`as1.warning.${W1}`)).toBeOnTheScreen();
  });

  test('the banner shows for a warning to appeal, and AS1 opens once per new warning', async () => {
    member('active');
    read.mockResolvedValue(ACTIVE({ warnings: [warning()] as never }));
    await withQueries(<RestrictedBanner />);
    expect(await screen.findByTestId('as1.banner')).toHaveTextContent(/You've had a warning/);
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/account/restricted'));
    expect(mockRouter.push).toHaveBeenCalledTimes(1);
    await screen.unmount();
    mockRouter.push.mockClear();
    await withQueries(<RestrictedBanner />);
    await screen.findByTestId('as1.banner');
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  test('an appealed warning leaves no banner', async () => {
    member('active');
    read.mockResolvedValue(
      ACTIVE({
        warnings: [warning({ appeal: { public_ref: 'A-1', status: 'submitted' } })] as never,
      }),
    );
    await withQueries(<RestrictedBanner />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByTestId('as1.banner')).toBeNull();
  });
});

describe("H6's group (P-0715)", () => {
  test('with no member (signed out, or the session ended), A0 takes over: sign-in, not an error', async () => {
    await render(<BlockedLayout />);
    expect(screen.getByTestId('redirect')).toHaveTextContent('/');
  });

  test('a suspended member stays in it', async () => {
    member('suspended');
    await render(<BlockedLayout />);
    expect(screen.getByTestId('blocked.stack')).toBeOnTheScreen();
  });
});

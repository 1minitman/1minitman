import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Linking } from 'react-native';
import DeletionPending from '@/app/(deletion)/deletion-pending';
import DeleteAccount from '@/app/account/delete';
import ConfirmDeletion from '@/app/account/delete/confirm';
import DeletionScheduled from '@/app/deletion-set';
import { session } from '@/lib/auth/session';
import { billingCalls } from '@/lib/billing';
import { billing, subscription } from '@/lib/billing.test-support';
import { deletionCalls, useDeletionDraft } from '@/lib/deletion';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { reauthCalls } from '@/lib/reauth';
import { settingsCalls } from '@/lib/settings';
import { standingCalls } from '@/lib/standing';
import { STANDING } from '@/lib/standing.test-support';
import { useSessionStore } from '@/stores/session';

// AS2–AS5, account deletion and Keep (MOD-16-MOB-03, P-1433), against a stand-in API and router.
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() };
let mockParams: Record<string, string> = {};
const mockRedirect = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  Stack: { Screen: () => null },
  Redirect: ({ href }: { href: string }) => {
    mockRedirect(href);
    return null;
  },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({
  session: { signOut: jest.fn(() => Promise.resolve()), rereadMember: jest.fn() },
  unsignedApi: { GET: jest.fn() },
}));
jest.mock('@/lib/standing', () => ({
  ...jest.requireActual('@/lib/standing'),
  standingCalls: { read: jest.fn(), appeal: jest.fn() },
}));
jest.mock('@/lib/billing', () => ({
  ...jest.requireActual('@/lib/billing'),
  billingCalls: { billing: jest.fn() },
}));
jest.mock('@/lib/deletion', () => ({
  ...jest.requireActual('@/lib/deletion'),
  deletionCalls: { request: jest.fn(), keep: jest.fn() },
}));
jest.mock('@/lib/reauth', () => ({
  ...jest.requireActual('@/lib/reauth'),
  reauthCalls: { start: jest.fn(), password: jest.fn(), code: jest.fn() },
}));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn() },
}));

const SCHEDULED = '2027-01-15T12:00:00.000Z';
const ACTIVE = STANDING({
  status: 'active',
  restriction: null,
  actions: ['export', 'help', 'sign_out', 'delete'],
});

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

const open = async (element: ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
};

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
  useNetworkStore.setState({ online: true });
  useDeletionDraft.getState().clear();
  useDeletionDraft.getState().closed();
  jest.mocked(standingCalls.read).mockResolvedValue(ACTIVE);
  jest.mocked(billingCalls.billing).mockResolvedValue(billing({ subscription: null }));
});

describe('AS2', () => {
  test('reasons, the warm reply and story opt-in for "I met someone", then Continue keeps them', async () => {
    await open(<DeleteAccount />);
    expect(screen.queryByTestId('as2.met')).toBeNull();
    await fireEvent.press(screen.getByTestId('as2.reason.met'));
    await fireEvent.press(screen.getByTestId('as2.reason.cost'));
    expect(screen.getByTestId('as2.met')).toHaveTextContent(/wonderful news/);
    await fireEvent(screen.getByTestId('as2.story'), 'valueChange', true);
    await fireEvent.changeText(screen.getByTestId('as2.note'), 'Thank you');
    await waitFor(() => expect(screen.getByTestId('as2.continue')).toBeEnabled());
    await fireEvent.press(screen.getByTestId('as2.continue'));
    expect(useDeletionDraft.getState().draft).toEqual({
      reasons: ['met', 'cost'],
      note: 'Thank you',
      storyOptIn: true,
    });
    expect(mockRouter.push).toHaveBeenCalledWith('/account/delete/confirm');
  });

  test('a store plan: the warning and a link to the store; a web plan: the cancel note', async () => {
    jest.mocked(billingCalls.billing).mockResolvedValue(billing());
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await open(<DeleteAccount />);
    expect(await screen.findByTestId('as2.store')).toHaveTextContent(/does not cancel your plan/);
    await fireEvent.press(screen.getByTestId('as2.storeLink'));
    expect(openURL).toHaveBeenCalledWith('https://apps.example.test/account/subscriptions');
    expect(screen.queryByTestId('as2.web')).toBeNull();
  });

  test('a web plan says the server cancels it', async () => {
    jest
      .mocked(billingCalls.billing)
      .mockResolvedValue(billing({ subscription: subscription({ billed_via: 'flutterwave' }) }));
    await open(<DeleteAccount />);
    expect(await screen.findByTestId('as2.web')).toHaveTextContent(/web plan will be cancelled/);
    expect(screen.queryByTestId('as2.store')).toBeNull();
  });

  test('Continue waits for the delete action and the connection', async () => {
    jest
      .mocked(standingCalls.read)
      .mockResolvedValue(STANDING({ status: 'active', restriction: null, actions: ['sign_out'] }));
    await open(<DeleteAccount />);
    expect(await screen.findByTestId('as2.notAllowed')).toBeOnTheScreen();
    expect(screen.getByTestId('as2.continue')).toBeDisabled();
  });

  test('offline: Continue is off and says why', async () => {
    useNetworkStore.setState({ online: false });
    await open(<DeleteAccount />);
    expect(await screen.findByTestId('as2.offline')).toBeOnTheScreen();
    await waitFor(() => expect(standingCalls.read).toHaveBeenCalled());
    expect(screen.getByTestId('as2.continue')).toBeDisabled();
  });

  test('a note over 500 characters is refused on the field', async () => {
    await open(<DeleteAccount />);
    await fireEvent.changeText(screen.getByTestId('as2.note'), 'x'.repeat(501));
    expect(await screen.findByText('Keep it to 500 characters or fewer.')).toBeOnTheScreen();
    expect(screen.getByTestId('as2.continue')).toBeDisabled();
  });
});

describe('AS3', () => {
  const fill = async (secret = 'synthetic-password', typed = 'delete') => {
    await fireEvent.changeText(screen.getByTestId('as3.secret'), secret);
    await fireEvent.changeText(screen.getByTestId('as3.type'), typed);
  };

  test('needs the secret and the typed word; then re-authenticates and schedules with the draft', async () => {
    useDeletionDraft.getState().setDraft({ reasons: ['break'], note: '', storyOptIn: false });
    jest.mocked(reauthCalls.password).mockResolvedValue(undefined);
    jest.mocked(deletionCalls.request).mockResolvedValue({ scheduled_for: SCHEDULED });
    await open(<ConfirmDeletion />);
    await fill('synthetic-password', 'DELET');
    expect(screen.getByTestId('as3.confirm')).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId('as3.type'), 'delete');
    await fireEvent.press(screen.getByTestId('as3.confirm'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/deletion-set'));
    expect(useDeletionDraft.getState().scheduledFor).toBe(SCHEDULED);
    expect(reauthCalls.password).toHaveBeenCalledWith('synthetic-password');
    expect(deletionCalls.request).toHaveBeenCalledWith(
      { reasons: ['break'], note: '', storyOptIn: false },
      expect.any(String),
    );
    expect(useDeletionDraft.getState().draft.reasons).toEqual([]);
  });

  test('a wrong password is said on the field and nothing is scheduled', async () => {
    jest.mocked(reauthCalls.password).mockRejectedValue(refusal('invalid_credentials', 401));
    await open(<ConfirmDeletion />);
    await fill();
    await fireEvent.press(screen.getByTestId('as3.confirm'));
    await waitFor(() => expect(reauthCalls.password).toHaveBeenCalled());
    expect(deletionCalls.request).not.toHaveBeenCalled();
    expect(screen.queryByTestId('as3.error')).toBeNull();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  test('a refused deletion shows its error; the retry keeps the same key', async () => {
    jest.mocked(reauthCalls.password).mockResolvedValue(undefined);
    jest
      .mocked(deletionCalls.request)
      .mockRejectedValueOnce(refusal('deletion_state', 409))
      .mockResolvedValueOnce({ scheduled_for: SCHEDULED });
    await open(<ConfirmDeletion />);
    await fill();
    await fireEvent.press(screen.getByTestId('as3.confirm'));
    expect(await screen.findByTestId('as3.error')).toBeOnTheScreen();
    await fill();
    await fireEvent.press(screen.getByTestId('as3.confirm'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalled());
    const keys = jest.mocked(deletionCalls.request).mock.calls.map((call) => call[1]);
    expect(keys[0]).toBe(keys[1]);
  });

  test('"e-mail me a code" switches to the code and uses it', async () => {
    jest
      .mocked(reauthCalls.start)
      .mockResolvedValue({ destination_hint: 'm***@example.test' } as never);
    jest.mocked(reauthCalls.code).mockResolvedValue(undefined);
    jest.mocked(deletionCalls.request).mockResolvedValue({ scheduled_for: SCHEDULED });
    await open(<ConfirmDeletion />);
    await fireEvent.press(screen.getByTestId('as3.sendCode'));
    expect(
      await screen.findByText('Enter the code we sent to m***@example.test.'),
    ).toBeOnTheScreen();
    await fill('123456');
    await fireEvent.press(screen.getByTestId('as3.confirm'));
    await waitFor(() => expect(reauthCalls.code).toHaveBeenCalledWith('123456'));
  });

  test('offline: Confirm is off', async () => {
    useNetworkStore.setState({ online: false });
    await open(<ConfirmDeletion />);
    await fill();
    expect(screen.getByTestId('as3.confirm')).toBeDisabled();
    expect(screen.getByTestId('as3.offline')).toBeOnTheScreen();
  });
});

describe('AS4', () => {
  test('the date AS3 held, in the member language; Close signs out, lets go of it and goes to A0', async () => {
    useDeletionDraft.getState().scheduled(SCHEDULED);
    await open(<DeletionScheduled />);
    expect(screen.getByTestId('as4.date')).toHaveTextContent('Deletion set for 15 January 2027.');
    await fireEvent.press(screen.getByTestId('as4.close'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'));
    expect(session.signOut).toHaveBeenCalled();
    expect(useDeletionDraft.getState().scheduledFor).toBeNull();
  });

  test.each<Record<string, string>>([{}, { at: SCHEDULED }])(
    'reached without AS3 in this launch (a link, params %o): redirects, shows nothing, signs nothing out',
    async (params) => {
      mockParams = params;
      await open(<DeletionScheduled />);
      expect(mockRedirect).toHaveBeenCalledWith('/');
      expect(screen.queryByTestId('screen.AS4')).toBeNull();
      expect(screen.queryByTestId('as4.close')).toBeNull();
      expect(session.signOut).not.toHaveBeenCalled();
    },
  );
});

describe('AS5', () => {
  beforeEach(() => {
    useSessionStore.setState({
      member: { id: 'x', status: 'deletion_pending', onboarding_step: 10 } as never,
    });
    jest.useFakeTimers({
      now: Date.parse(SCHEDULED) - 7 * 86_400_000 - 1000,
      doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'],
    });
    jest.mocked(settingsCalls.me).mockResolvedValue({ deletion_scheduled_for: SCHEDULED } as never);
  });
  afterEach(() => {
    jest.useRealTimers();
    useSessionStore.setState({ member: null });
  });

  test('days left and the date; Keep cancels and reads the member again', async () => {
    jest.mocked(deletionCalls.keep).mockResolvedValue(undefined);
    await open(<DeletionPending />);
    expect(await screen.findByTestId('as5.daysLeft')).toHaveTextContent(/^8 days left/);
    expect(screen.getByTestId('as5.date')).toHaveTextContent('Deletion set for 15 January 2027.');
    await fireEvent.press(screen.getByTestId('as5.keep'));
    await waitFor(() => expect(session.rereadMember).toHaveBeenCalled());
    expect(deletionCalls.keep).toHaveBeenCalled();
  });

  test('once the status is no longer pending, the app starts again from A0', async () => {
    await open(<DeletionPending />);
    useSessionStore.setState({
      member: { id: 'x', status: 'active', onboarding_step: 10 } as never,
    });
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'));
  });

  test('"No, continue deleting" signs out', async () => {
    await open(<DeletionPending />);
    await fireEvent.press(await screen.findByTestId('as5.continue'));
    await waitFor(() => expect(session.signOut).toHaveBeenCalled());
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  test('a deletion the console set cannot be kept here: it says so and leaves sign-out', async () => {
    jest.mocked(deletionCalls.keep).mockRejectedValue(refusal('deletion_state', 409));
    await open(<DeletionPending />);
    await fireEvent.press(await screen.findByTestId('as5.keep'));
    expect(await screen.findByTestId('as5.cantKeep')).toBeOnTheScreen();
    expect(screen.queryByTestId('as5.keep')).toBeNull();
    expect(screen.getByTestId('as5.continue')).toBeOnTheScreen();
  });

  test('offline: Keep is off', async () => {
    useNetworkStore.setState({ online: false });
    await open(<DeletionPending />);
    expect(await screen.findByTestId('as5.keep')).toBeDisabled();
  });
});

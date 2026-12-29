import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';
import NewSignIn from '@/app/security/new-sign-in';
import Security from '@/app/settings/security';
import ChangePassword from '@/app/settings/security/password';
import { securityCalls, type MemberSession } from '@/lib/auth/security';
import { session } from '@/lib/auth/session';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { AppError } from '@/lib/errors';

// MOD-03-MOB-08: PM5, PM7 and PM6 against a stand-in API and router. The words are the
// catalogue's (boards M-PM5, M-PM7, M-PM6).
const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
let mockParams: Record<string, string | undefined> = {};
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
}));
jest.mock('@/lib/auth/session', () => ({ session: { signOut: jest.fn() } }));
jest.mock('@/lib/auth/security', () => ({
  ...jest.requireActual('@/lib/auth/security'),
  securityCalls: {
    email: jest.fn(),
    sessions: jest.fn(),
    endSession: jest.fn(),
    endOtherSessions: jest.fn(),
    changePassword: jest.fn(),
    answerSignIn: jest.fn(),
  },
}));

const calls = jest.mocked(securityCalls);
const signOut = jest.mocked(session.signOut);
const ID = '0190f0f0-0000-7000-8000-0000000000a1';
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const SESSIONS: MemberSession[] = [
  {
    id: 'aaaaaaaa-0000-4000-8000-000000000001',
    auth_method: 'password',
    created_at: iso(86_400_000),
    last_used_at: iso(0),
    city: 'Lagos, Nigeria',
    device: { platform: 'ios', model: 'iPhone 13' },
    current: true,
  },
  {
    id: 'aaaaaaaa-0000-4000-8000-000000000002',
    auth_method: 'password',
    created_at: iso(86_400_000),
    last_used_at: iso(2 * 3_600_000),
    city: 'Abuja, Nigeria',
    device: { platform: 'android', model: null },
    current: false,
  },
  {
    id: 'aaaaaaaa-0000-4000-8000-000000000003',
    auth_method: 'google',
    created_at: iso(86_400_000),
    last_used_at: iso(3 * 86_400_000),
    city: null,
    device: null,
    current: false,
  },
];
const refusal = (reason: string, extra: Partial<AppError> = {}) =>
  new AppError({
    reason,
    status: 422,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
    ...extra,
  });
const assertive = { accessibilityRole: 'alert', accessibilityLiveRegion: 'assertive' };

const withQueries = async (element: ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
};

const startedOn = Platform.OS;
beforeEach(() => {
  jest.clearAllMocks();
  Platform.OS = startedOn;
  mockParams = {};
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  calls.email.mockResolvedValue({ email: 'ada@example.test', verified: true });
  calls.sessions.mockResolvedValue(SESSIONS);
});

describe('PM5 password and security', () => {
  it('lists every session, this one marked, and the always-on alerts', async () => {
    await withQueries(<Security />);
    expect(await screen.findByText('WHERE YOU’RE SIGNED IN · 3')).toBeOnTheScreen();
    expect(screen.getByText('Password & security')).toBeOnTheScreen();
    expect(screen.getByText('ada@example.test · verified')).toBeOnTheScreen();
    expect(screen.getByText('iPhone 13')).toBeOnTheScreen();
    expect(screen.getByText('THIS DEVICE')).toBeOnTheScreen();
    expect(screen.getByText('Lagos, Nigeria · active now')).toBeOnTheScreen();
    expect(screen.getByText('An Android phone')).toBeOnTheScreen();
    expect(screen.getByText('Abuja, Nigeria · 2 hours ago')).toBeOnTheScreen();
    expect(screen.getByText('A new device')).toBeOnTheScreen();
    expect(screen.getByText('3 days ago')).toBeOnTheScreen();
    expect(screen.getAllByText('ALWAYS ON')).toHaveLength(2);
    expect(screen.queryByTestId(`security.device.${SESSIONS[0]!.id}`)).toBeNull();
    expect(screen.queryByText(/See an example/)).toBeNull();
    expect(screen.queryByText(/Changed/)).toBeNull();
  });

  it('an unverified address shows on its own; the password row opens PM7', async () => {
    calls.email.mockResolvedValue({ email: 'ada@example.test', verified: false });
    await withQueries(<Security />);
    expect(await screen.findByText('ada@example.test')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('security.password'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings/security/password');
  });

  it('signs out one device, then every other one, and reads the list again', async () => {
    calls.endSession.mockResolvedValue();
    calls.endOtherSessions.mockResolvedValue();
    await withQueries(<Security />);
    const other = SESSIONS[1]!.id;
    await fireEvent.press(await screen.findByTestId(`security.device.${other}`));
    expect(calls.endSession).toHaveBeenCalledWith(other);
    await waitFor(() => expect(calls.sessions).toHaveBeenCalledTimes(2));
    await fireEvent.press(screen.getByTestId('security.signOutOthers'));
    expect(calls.endOtherSessions).toHaveBeenCalled();
    await waitFor(() => expect(calls.sessions).toHaveBeenCalledTimes(3));
  });

  it('with only this device the button says so and does nothing', async () => {
    calls.sessions.mockResolvedValue([SESSIONS[0]!]);
    await withQueries(<Security />);
    expect(await screen.findByText('✓ Only this device is signed in')).toBeOnTheScreen();
    expect(screen.getByTestId('security.signOutOthers').props.accessibilityState).toMatchObject({
      disabled: true,
    });
  });

  it('while the list loads, the button keeps its label, disabled, and a press does nothing', async () => {
    let answer: (sessions: MemberSession[]) => void = () => {};
    calls.sessions.mockReturnValue(new Promise<MemberSession[]>((done) => (answer = done)));
    await withQueries(<Security />);
    const button = await screen.findByTestId('security.signOutOthers');
    expect(screen.getByText('Sign out of all other devices')).toBeOnTheScreen();
    expect(screen.queryByText('✓ Only this device is signed in')).toBeNull();
    expect(button.props.accessibilityState).toMatchObject({ disabled: true });
    await fireEvent.press(button);
    expect(calls.endOtherSessions).not.toHaveBeenCalled();
    answer(SESSIONS);
    await waitFor(() =>
      expect(screen.getByTestId('security.signOutOthers').props.accessibilityState).toMatchObject({
        disabled: false,
      }),
    );
  });

  it('a refused sign-out, or a list that cannot load, is an assertive alert', async () => {
    calls.endOtherSessions.mockRejectedValue(refusal('rate_limited', { status: 429 }));
    await withQueries(<Security />);
    // The button is there, disabled, before the list loads: press it once the list is in
    // (P-0666, a CI flake on a slow runner).
    await screen.findByTestId(`security.device.${SESSIONS[1]!.id}`);
    await fireEvent.press(screen.getByTestId('security.signOutOthers'));
    expect(await screen.findByTestId('security.error')).toHaveProp(
      'accessibilityLiveRegion',
      'assertive',
    );
  });

  it('the list failing to load says so', async () => {
    calls.sessions.mockRejectedValue(refusal('dependency_unavailable', { status: 503 }));
    await withQueries(<Security />);
    expect((await screen.findByTestId('security.error')).props).toMatchObject(assertive);
  });
});

describe('PM7 change password', () => {
  const fill = async (current: string, next: string) => {
    await fireEvent.changeText(screen.getByTestId('changePassword.current'), current);
    await fireEvent.changeText(screen.getByTestId('changePassword.new'), next);
    await fireEvent.press(screen.getByTestId('changePassword.save'));
  };

  it('P-1189: with the minimum from config, PM7 shows it, checks it first, and words a refusal with it', async () => {
    useConfigStore.setState({ config: CONFIG({ config: { 'auth.password_min_length': 10 } }) });
    try {
      await withQueries(<ChangePassword />);
      expect(screen.getByTestId('changePassword.ruleLength')).toHaveTextContent(/10/);
      await fill('old-one', 'short1');
      expect(calls.changePassword).not.toHaveBeenCalled();
      expect(screen.getByTestId('changePassword.new.error')).toHaveTextContent(/10/);
      calls.changePassword.mockRejectedValue(
        refusal('validation', {
          fields: [{ path: 'new_password', code: 'too_short', message: 'x' }],
        }),
      );
      await fill('old-one', 'LongEnough2026!');
      expect(screen.getByTestId('changePassword.new.error')).toHaveTextContent(/10/);
    } finally {
      useConfigStore.setState({ config: null });
    }
  });

  it('P-1189: a password exactly at the minimum goes to the API', async () => {
    useConfigStore.setState({ config: CONFIG({ config: { 'auth.password_min_length': 10 } }) });
    try {
      calls.changePassword.mockResolvedValue();
      await withQueries(<ChangePassword />);
      await fill('old-one', 'Exactly10!');
      expect(calls.changePassword).toHaveBeenCalledWith('old-one', 'Exactly10!', true);
    } finally {
      useConfigStore.setState({ config: null });
    }
  });

  it('without the minimum from config, no length rule is shown', async () => {
    await withQueries(<ChangePassword />);
    expect(screen.queryByTestId('changePassword.ruleLength')).toBeNull();
  });

  it('changes it, signing out the other devices by default, and says so', async () => {
    Platform.OS = 'ios';
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    calls.changePassword.mockResolvedValue();
    await withQueries(<ChangePassword />);
    expect(screen.getByText('Not a common or leaked password')).toBeOnTheScreen();
    expect(screen.queryByText('Letters and numbers')).toBeNull();
    expect(screen.getByTestId('changePassword.signOutOthers').props.value).toBe(true);
    expect(screen.queryByTestId('changePassword.forgot')).toBeOnTheScreen();
    await fill('Jollof&Rice24', 'Suya&Sunsets2026');
    expect(calls.changePassword).toHaveBeenCalledWith('Jollof&Rice24', 'Suya&Sunsets2026', true);
    expect(screen.getByTestId('changePassword.saved')).toHaveTextContent(
      'Password changed. We emailed you to confirm.',
    );
    expect(announce).toHaveBeenCalledWith('Password changed. We emailed you to confirm.');
    expect(screen.getByText('Saved')).toBeOnTheScreen();
    expect(screen.getByTestId('changePassword.current').props.value).toBe('');
  });

  it('keeps the other devices when the switch is off; Forgot it? opens R1', async () => {
    calls.changePassword.mockResolvedValue();
    await withQueries(<ChangePassword />);
    await fireEvent(screen.getByTestId('changePassword.signOutOthers'), 'valueChange', false);
    await fill('a', 'b');
    expect(calls.changePassword).toHaveBeenCalledWith('a', 'b', false);
    await fireEvent.press(screen.getByTestId('changePassword.forgot'));
    expect(mockRouter.push).toHaveBeenCalledWith('/reset');
  });

  it.each([
    [true, 1],
    [false, 0],
  ])('with sign-out-others %s the device list is read again %i time(s)', async (others, times) => {
    calls.changePassword.mockResolvedValue();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    await render(
      <QueryClientProvider client={client}>
        <ChangePassword />
      </QueryClientProvider>,
    );
    if (!others) {
      await fireEvent(screen.getByTestId('changePassword.signOutOthers'), 'valueChange', false);
    }
    await fill('a', 'b');
    expect(
      invalidate.mock.calls.filter(([filter]) => filter?.queryKey?.[1] === 'sessions'),
    ).toHaveLength(times);
  });

  it('a pause after wrong tries is counted down, and Save stays off until it ends (P-1012)', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00.000Z') });
    calls.changePassword.mockRejectedValueOnce(
      refusal('locked', { status: 423, until: '2026-12-25T12:00:30.000Z' }),
    );
    await withQueries(<ChangePassword />);
    await fill('Jollof&Rice24', 'Suya&Sunsets2026');
    expect(screen.getByTestId('changePassword.wait.timer')).toHaveTextContent('0:30');
    expect(screen.getByTestId('changePassword.save')).toBeDisabled();
    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    expect(screen.getByTestId('changePassword.save')).toBeEnabled();
    jest.useRealTimers();
  });

  it('asks for both passwords before calling', async () => {
    await withQueries(<ChangePassword />);
    await fireEvent.press(screen.getByTestId('changePassword.save'));
    expect(screen.getByTestId('changePassword.current.error')).toHaveTextContent(
      'Enter Current password.',
    );
    expect(screen.getByTestId('changePassword.new.error')).toHaveTextContent('Enter New password.');
    expect(calls.changePassword).not.toHaveBeenCalled();
  });

  it.each([
    [
      refusal('invalid_credentials', { status: 401 }),
      'changePassword.current.error',
      'That isn’t your current password.',
    ],
    [
      refusal('validation', { fields: [{ path: 'new_password', code: 'breached', message: 'x' }] }),
      'changePassword.new.error',
      'This password has appeared in a data breach. Choose a different one.',
    ],
    [
      refusal('validation', {
        fields: [{ path: 'new_password', code: 'too_short', message: 'x' }],
      }),
      'changePassword.new.error',
      'Some details need fixing. Check the highlighted fields and try again.',
    ],
    [
      refusal('password_reset_required', { status: 409 }),
      'changePassword.error',
      'For your security, reset your password to change it.',
    ],
  ])('a refusal shows where it belongs (%#)', async (error, testID, words) => {
    calls.changePassword.mockRejectedValue(error);
    await withQueries(<ChangePassword />);
    await fill('a', 'b');
    expect(screen.getByTestId(testID)).toHaveTextContent(words);
    expect(screen.queryByTestId('changePassword.saved')).toBeNull();
  });
});

describe('PM6 new sign-in', () => {
  it('shows the hints as plain text and confirms "it was me"', async () => {
    mockParams = { id: ID, device: ' Tecno\u0000 Spark 10 ', city: 'Abuja' };
    calls.answerSignIn.mockResolvedValue();
    await withQueries(<NewSignIn />);
    expect(screen.getByText('New sign-in to your account')).toBeOnTheScreen();
    expect(screen.getByText('Tecno Spark 10 in Abuja. Was this you?')).toBeOnTheScreen();
    expect(screen.getByText('Was this you?')).toBeOnTheScreen();
    expect(screen.getByText('Abuja (approximate)')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('newSignIn.yes'));
    expect(calls.answerSignIn).toHaveBeenCalledWith(ID, 'was_me');
    expect(screen.getByTestId('newSignIn.confirmed')).toHaveTextContent(
      'Thanks. We’ll remember this device.',
    );
    expect(signOut).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('newSignIn.doneButton'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  it('"not me" secures the account, signs this phone out and offers R1', async () => {
    mockParams = { id: ID, device: 'Tecno Spark 10' };
    calls.answerSignIn.mockResolvedValue();
    await withQueries(<NewSignIn />);
    expect(screen.getByText('Tecno Spark 10 in an unknown place. Was this you?')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('newSignIn.no'));
    expect(calls.answerSignIn).toHaveBeenCalledWith(ID, 'not_me');
    expect(signOut).toHaveBeenCalled();
    expect(screen.getByText('ACCOUNT SECURED')).toBeOnTheScreen();
    expect(screen.getByText('We signed that device out')).toBeOnTheScreen();
    expect(screen.getByText('✓ Tecno Spark 10 is signed out')).toBeOnTheScreen();
    expect(screen.getByText(/Set a new one to sign in again/)).toBeOnTheScreen();
    expect(screen.queryByTestId('newSignIn.report')).toBeNull();
    await fireEvent.press(screen.getByTestId('newSignIn.setPassword'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/reset');
  });

  it('without hints only the question shows; an answered sign-in is an assertive alert', async () => {
    mockParams = { id: ID };
    calls.answerSignIn.mockRejectedValue(refusal('already_answered', { status: 409 }));
    await withQueries(<NewSignIn />);
    expect(screen.queryByTestId('newSignIn.alertCard')).toBeNull();
    expect(screen.queryByTestId('newSignIn.facts')).toBeNull();
    await fireEvent.press(screen.getByTestId('newSignIn.no'));
    expect(screen.getByTestId('newSignIn.error').props).toMatchObject(assertive);
    expect(signOut).not.toHaveBeenCalled();
    // P-1013 (TRX-789): answered already, so both answers are off and Done closes the screen.
    expect(screen.getByTestId('newSignIn.yes')).toBeDisabled();
    expect(screen.getByTestId('newSignIn.no')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('newSignIn.answeredDone'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('a malformed id shows nothing to answer; close goes back, or home', async () => {
    mockParams = { id: 'not-an-id', device: 'x' };
    await withQueries(<NewSignIn />);
    expect(screen.getByTestId('newSignIn.badLink')).toHaveTextContent(
      "We couldn't find that. It may have been removed.",
    );
    expect(screen.queryByTestId('newSignIn.yes')).toBeNull();
    await fireEvent.press(screen.getByTestId('nav.back'));
    expect(mockRouter.back).toHaveBeenCalled();
    mockRouter.canGoBack.mockReturnValueOnce(false);
    await fireEvent.press(screen.getByTestId('nav.back'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
    expect(screen.getByLabelText('Close')).toBeOnTheScreen();
  });
});

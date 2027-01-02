import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Platform, TextInput } from 'react-native';
import Locked from '@/app/(auth)/locked';
import SignIn from '@/app/(auth)/sign-in';
import SignedIn, { SIGNED_IN_HOLD_MS } from '@/app/(auth)/signed-in';
import VerifyCode from '@/app/(auth)/verify-code';
import VerifyDevice from '@/app/(auth)/verify-device';
import { SIGN_IN_LINKS } from '@/lib/auth/sign-in-links';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { session } from '@/lib/auth/session';
import { signInCalls } from '@/lib/auth/sign-in';
import { AppError } from '@/lib/errors';
import { useSessionStore } from '@/stores/session';
import { useSignInStore } from '@/stores/sign-in';
import { keepPendingLink, resetColdStartForTest } from '@/lib/cold-start';

// MOD-03-MOB-06: L1, L1·E, X1, L2, L3 and L4 against a stand-in API and router. The words are
// the catalogue's (boards M-L1, M-L1E, M-X1, M-L2, M-L3, M-L4).
const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
// L1 holds the Google and Apple flow: its native sign-in modules are not in Jest.
jest.mock('@/lib/auth/provider-tokens', () => ({ providerTokens: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ session: { begin: jest.fn() } }));
jest.mock('@/lib/auth/device', () => ({ deviceDetails: jest.fn(() => ({ model: 'iPhone 15' })) }));
jest.mock('@/lib/auth/sign-in', () => ({
  ...jest.requireActual('@/lib/auth/sign-in'),
  signInCalls: { login: jest.fn(), startDevice: jest.fn(), verifyDevice: jest.fn() },
}));

const calls = jest.mocked(signInCalls);
const begin = jest.mocked(session.begin);
const PAIR = {
  token_type: 'Bearer' as const,
  access_token: 'a',
  access_token_expires_at: '2026-12-11T10:15:00.000Z',
  refresh_token: 'r',
  refresh_token_expires_at: '2027-01-11T10:00:00.000Z',
};
const refusal = (reason: string, extra: Partial<AppError> = {}) =>
  new AppError({
    reason,
    status: 401,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
    ...extra,
  });

const startedOn = Platform.OS;
beforeEach(() => {
  jest.clearAllMocks();
  Platform.OS = startedOn;
  begin.mockResolvedValue({
    id: 'm1',
    status: 'active',
    onboarding_step: 10,
    onboarding_completed_at: null,
    locale: 'en',
  });
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useSignInStore.getState().reset();
  for (const key of Object.keys(SIGN_IN_LINKS))
    delete SIGN_IN_LINKS[key as keyof typeof SIGN_IN_LINKS];
});
afterEach(() => {
  jest.useRealTimers();
});

const fillAndSubmit = async () => {
  await fireEvent.changeText(screen.getByTestId('signIn.email'), ' ada@example.test ');
  await fireEvent.changeText(screen.getByTestId('signIn.password'), 'Jollof&Rice24');
  await fireEvent.press(screen.getByTestId('signIn.submit'));
};

describe('L1 sign in', () => {
  it('Return moves from the e-mail to the password, and signs in only when both are filled (P-1447)', async () => {
    const focus = jest.spyOn(TextInput.prototype, 'focus');
    await render(<SignIn />);
    const email = screen.getByTestId('signIn.email');
    const password = screen.getByTestId('signIn.password');
    expect(email).toHaveProp('returnKeyType', 'next');
    expect(password).toHaveProp('returnKeyType', 'go');
    await fireEvent(email, 'submitEditing');
    expect(focus).toHaveBeenCalled();
    await fireEvent(password, 'submitEditing');
    expect(calls.login).not.toHaveBeenCalled();
    focus.mockRestore();
  });

  it('shows the board copy; links to screens not built yet stay hidden', async () => {
    await render(<SignIn />);
    expect(screen.getByText('Welcome back')).toBeOnTheScreen();
    expect(screen.getByText('Sign in to pick up where you left off.')).toBeOnTheScreen();
    for (const id of [
      'signIn.forgot',
      'signIn.phone',
      'signIn.google',
      'signIn.apple',
      'signIn.createAccount',
    ]) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });

  it('phone sign-in (P1) shows only while the public config turns it on (P-0881)', async () => {
    useConfigStore.setState({ config: CONFIG({ sign_in: { phone: true } }) });
    await render(<SignIn />);
    await fireEvent.press(screen.getByTestId('signIn.phone'));
    expect(mockRouter.push).toHaveBeenCalledWith('/sign-in-phone');
    await screen.unmount();
    useConfigStore.setState({ config: CONFIG({ sign_in: { phone: false } }) });
    await render(<SignIn />);
    expect(screen.queryByTestId('signIn.phone')).toBeNull();
    useConfigStore.setState({ config: null });
  });

  it('shows each link once its route exists', async () => {
    Object.assign(SIGN_IN_LINKS, {
      forgot: '/forgot',
      google: '/g',
      apple: '/a',
      signUp: '/sign-up',
    });
    await render(<SignIn />);
    expect(screen.getByText('OR SIGN IN WITH', { includeHiddenElements: true })).toBeOnTheScreen();
    // P-1075: a 44 pt target, not just the height of its text.
    expect(screen.getByTestId('signIn.forgot').props.className).toContain('min-h-touch');
    await fireEvent.press(screen.getByTestId('signIn.forgot'));
    await fireEvent.press(screen.getByTestId('signIn.createAccount'));
    expect(mockRouter.push.mock.calls).toEqual([['/forgot'], ['/sign-up']]);
  });

  it('a known device signs in, begins the session and opens L4', async () => {
    calls.login.mockResolvedValue({ kind: 'signed_in', pair: PAIR, newDevice: false });
    await render(<SignIn />);
    await fillAndSubmit();
    expect(calls.login).toHaveBeenCalledWith(' ada@example.test ', 'Jollof&Rice24');
    expect(begin).toHaveBeenCalledWith(PAIR);
    expect(mockRouter.replace).toHaveBeenCalledWith('/signed-in');
    expect(useSignInStore.getState().email).toBe('ada@example.test');
  });

  it('a session that cannot begin leaves the entry route to decide', async () => {
    calls.login.mockResolvedValue({ kind: 'signed_in', pair: PAIR, newDevice: false });
    begin.mockRejectedValueOnce(refusal('bad_response'));
    await render(<SignIn />);
    await fillAndSubmit();
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  it('on iOS a refusal is said aloud (no live regions there)', async () => {
    Platform.OS = 'ios';
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    calls.login.mockRejectedValue(refusal('rate_limited'));
    await render(<SignIn />);
    await fillAndSubmit();
    expect(announce).toHaveBeenCalledWith(screen.getByTestId('signIn.error').props.children);
  });

  it('an unseen device goes to L2 with the pending sign-in', async () => {
    calls.login.mockResolvedValue({
      kind: 'confirm_device',
      pendingToken: 'p1',
      pendingExpiresAt: '2026-12-11T10:15:00.000Z',
      channels: ['email', 'sms'],
    });
    await render(<SignIn />);
    await fillAndSubmit();
    expect(useSignInStore.getState().pending?.token).toBe('p1');
    expect(mockRouter.push).toHaveBeenCalledWith('/verify-device');
  });

  it('L1·E: a wrong password says so, clears the password and keeps the e-mail', async () => {
    calls.login.mockRejectedValue(refusal('invalid_credentials'));
    Object.assign(SIGN_IN_LINKS, { forgot: '/forgot', google: '/g' });
    await render(<SignIn />);
    await fillAndSubmit();
    expect(
      screen.getByText(
        'That email and password don’t match. Check for typos or reset your password.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('signIn.password').props.value).toBe('');
    expect(screen.getByTestId('signIn.email').props.value).toBe(' ada@example.test ');
    expect(screen.getByTestId('signIn.reset')).toBeOnTheScreen();
    expect(screen.getByText('Use that instead')).toBeOnTheScreen();
  });

  it('a lockout opens X1; any other refusal shows its message', async () => {
    calls.login.mockRejectedValueOnce(refusal('locked', { until: '2026-12-11T10:15:00.000Z' }));
    await render(<SignIn />);
    await fillAndSubmit();
    expect(useSignInStore.getState().lockedUntil).toBe('2026-12-11T10:15:00.000Z');
    expect(mockRouter.replace).toHaveBeenCalledWith('/locked');

    calls.login.mockRejectedValueOnce(refusal('rate_limited'));
    await fillAndSubmit();
    expect(screen.getByTestId('signIn.error')).toBeOnTheScreen();
  });
});

describe('X1 too many tries', () => {
  it('counts the pause down and returns to L1 at zero', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-11T10:00:00.000Z') });
    useSignInStore.getState().locked('2026-12-11T10:15:00.000Z');
    await render(<Locked />);
    expect(screen.getByText('Let’s pause for 15 minutes')).toBeOnTheScreen();
    expect(screen.getByTestId('locked.timer')).toHaveTextContent('15:00');
    expect(screen.queryByTestId('locked.reset')).toBeNull();
    await act(async () => {
      jest.advanceTimersByTime(15 * 60_000);
    });
    expect(mockRouter.replace).toHaveBeenCalledWith('/sign-in');
  });

  it('offers the reset once R1 exists', async () => {
    Object.assign(SIGN_IN_LINKS, { forgot: '/forgot' });
    useSignInStore.getState().locked(new Date(Date.now() + 60_000).toISOString());
    await render(<Locked />);
    expect(screen.getByTestId('locked.body')).toHaveTextContent(
      /You can reset your password now\./,
    );
    await fireEvent.press(screen.getByTestId('locked.reset'));
    expect(mockRouter.push).toHaveBeenCalledWith('/forgot');
  });
});

describe('L2 confirm it is you', () => {
  it('lists the offered channels in the board order and sends the code by the one picked', async () => {
    useSignInStore
      .getState()
      .confirmDevice({ token: 'p1', expiresAt: 'x', channels: ['email', 'sms'] });
    const code = { destination_hint: '+234 ••• ••• 4521', resend_at: 'x', expires_at: 'x' };
    calls.startDevice.mockResolvedValue(code);
    await render(<VerifyDevice />);
    expect(
      screen.getByText(
        'You’re signing in on a new phone. Choose where we should send a 6-digit code.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('verifyDevice.method.sms').props.accessibilityState).toEqual({
      checked: true,
    });
    await fireEvent.press(screen.getByTestId('verifyDevice.method.email'));
    await fireEvent.press(screen.getByTestId('verifyDevice.sendCode'));
    expect(calls.startDevice).toHaveBeenCalledWith('p1', 'email');
    expect(useSignInStore.getState().sent).toEqual({ channel: 'email', code });
    expect(mockRouter.push).toHaveBeenCalledWith('/verify-code');
    expect(screen.queryByTestId('verifyDevice.help')).toBeNull();
  });

  it('a refused send is an assertive alert', async () => {
    useSignInStore.getState().confirmDevice({ token: 'p1', expiresAt: 'x', channels: ['email'] });
    calls.startDevice.mockRejectedValue(refusal('rate_limited', { status: 429 }));
    await render(<VerifyDevice />);
    await fireEvent.press(screen.getByTestId('verifyDevice.sendCode'));
    expect(screen.getByTestId('verifyDevice.error').props).toMatchObject({
      accessibilityRole: 'alert',
      accessibilityLiveRegion: 'assertive',
    });
    expect(mockRouter.push).not.toHaveBeenCalled();
  });
});

describe('L3 enter the code', () => {
  const at = new Date('2026-12-11T10:00:00.000Z').getTime();
  const open = async (channels: ('email' | 'sms' | 'whatsapp' | 'voice')[] = ['email', 'sms']) => {
    jest.useFakeTimers({ now: at });
    useSignInStore.getState().confirmDevice({ token: 'p1', expiresAt: 'x', channels });
    useSignInStore.getState().codeSent('sms', {
      destination_hint: '+234 ••• ••• 4521',
      resend_at: new Date(at + 42_000).toISOString(),
      expires_at: new Date(at + 10 * 60_000).toISOString(),
    });
    await render(<VerifyCode />);
  };

  it('says where the code went, waits to resend, and verifies six digits', async () => {
    calls.verifyDevice.mockResolvedValue({ kind: 'signed_in', pair: PAIR, newDevice: true });
    await open();
    expect(screen.getByTestId('verifyCode.sent')).toHaveTextContent(
      'We texted a 6-digit code to +234 ••• ••• 4521. It expires in 10 minutes.',
    );
    expect(screen.getByTestId('verifyCode.resendIn')).toHaveTextContent('Resend code in 0:42');
    // Not a live region: a ticking countdown would be read every second.
    expect(screen.getByTestId('verifyCode.resendIn').props.accessibilityLiveRegion).toBeUndefined();
    expect(screen.getByText('Enter all 6 digits to continue')).toBeOnTheScreen();
    expect(screen.queryByTestId('verifyCode.noText')).toBeNull();
    // Focused on arrival (P-0996): the keyboard is up without a tap on the boxes.
    expect(screen.getByTestId('verifyCode.input').props.autoFocus).toBe(true);
    await fireEvent.changeText(screen.getByTestId('verifyCode.input'), 'Your code is 482913');
    await fireEvent.press(screen.getByTestId('verifyCode.submit'));
    expect(calls.verifyDevice).toHaveBeenCalledWith('p1', '482913');
    expect(begin).toHaveBeenCalledWith(PAIR);
    expect(useSignInStore.getState().newDevice).toBe(true);
    expect(mockRouter.replace).toHaveBeenCalledWith('/signed-in');
  });

  it('a wrong code by text names the tries left; resend comes back after the wait', async () => {
    calls.verifyDevice.mockRejectedValue(refusal('code_wrong', { status: 422, triesLeft: 2 }));
    calls.startDevice.mockResolvedValue({
      destination_hint: '+234 ••• ••• 4521',
      resend_at: new Date(at + 120_000).toISOString(),
      expires_at: new Date(at + 10 * 60_000).toISOString(),
    });
    await open();
    await fireEvent.changeText(screen.getByTestId('verifyCode.input'), '000000');
    await fireEvent.press(screen.getByTestId('verifyCode.submit'));
    expect(screen.getByTestId('verifyCode.error')).toHaveTextContent(
      'That code isn’t right. Check the latest text and try again. 2 tries left.',
    );
    expect(screen.getByTestId('verifyCode.error').props).toMatchObject({
      accessibilityRole: 'alert',
      accessibilityLiveRegion: 'assertive',
    });
    await act(async () => {
      jest.advanceTimersByTime(43_000);
    });
    await fireEvent.press(screen.getByTestId('verifyCode.resend'));
    expect(calls.startDevice).toHaveBeenCalledWith('p1', 'sms');
    await fireEvent.press(screen.getByTestId('verifyCode.changeMethod'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('a good code whose session cannot begin goes to the entry route', async () => {
    calls.verifyDevice.mockResolvedValue({ kind: 'signed_in', pair: PAIR, newDevice: true });
    begin.mockRejectedValueOnce(refusal('bad_response'));
    await open();
    await fireEvent.changeText(screen.getByTestId('verifyCode.input'), '482913');
    await fireEvent.press(screen.getByTestId('verifyCode.submit'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  it('says once that the code can be sent again, not every second', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    await open();
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    expect(announce).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(33_000);
    });
    expect(announce.mock.calls).toEqual([['Resend code']]);
  });

  it('offers WhatsApp or a voice call only when the API offers both', async () => {
    calls.startDevice.mockResolvedValue({ destination_hint: 'h', resend_at: 'x', expires_at: 'x' });
    await open(['sms', 'whatsapp', 'voice']);
    expect(screen.getByText('No text after a minute?')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('verifyCode.alt.voice'));
    expect(calls.startDevice).toHaveBeenCalledWith('p1', 'voice');
  });
});

describe('L4 welcome back', () => {
  it('greets by first name, names this phone after a new device, then opens the first screen', async () => {
    jest.useFakeTimers();
    useSessionStore.getState().setMember({
      id: 'm1',
      status: 'active',
      onboarding_step: 10,
      onboarding_completed_at: null,
      locale: 'en',
      first_name: 'Ada',
    });
    useSignInStore.getState().signedIn(true);
    await render(<SignedIn />);
    expect(screen.getByTestId('signedIn.title')).toHaveTextContent('Welcome back, Ada');
    expect(screen.getByText('Getting your specs ready…')).toBeOnTheScreen();
    expect(screen.getByTestId('signedIn.notice')).toHaveTextContent(
      /New sign-in on iPhone 15.*We emailed you about it\./,
    );
    expect(screen.queryByTestId('signedIn.notMe')).toBeNull();
    await act(async () => {
      jest.advanceTimersByTime(SIGNED_IN_HOLD_MS);
    });
    expect(mockRouter.replace).toHaveBeenCalledWith('/specs');
  });

  it('a link that started the app before the sign-in continues there (P-1045)', async () => {
    jest.useFakeTimers();
    useSessionStore.getState().setMember({
      id: 'm1',
      status: 'active',
      onboarding_step: 10,
      onboarding_completed_at: null,
      locale: 'en',
      first_name: 'Ada',
    });
    useSignInStore.getState().signedIn(false);
    keepPendingLink('/billing/grace');
    await render(<SignedIn />);
    await act(async () => {
      jest.advanceTimersByTime(SIGNED_IN_HOLD_MS);
    });
    expect(mockRouter.replace).toHaveBeenCalledWith('/billing/grace');
    resetColdStartForTest();
  });

  it('no notice for a known device; "Welcome back" without a name', async () => {
    useSessionStore.getState().clear();
    useSignInStore.getState().signedIn(false);
    await render(<SignedIn />);
    expect(screen.getByTestId('signedIn.title')).toHaveTextContent('Welcome back');
    expect(screen.queryByTestId('signedIn.notice')).toBeNull();
  });
});

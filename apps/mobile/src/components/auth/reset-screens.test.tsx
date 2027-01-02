import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo, TextInput } from 'react-native';
import ResetCode from '@/app/(auth)/reset/code';
import ResetDone from '@/app/(auth)/reset/done';
import ResetStart from '@/app/(auth)/reset/index';
import NewPassword from '@/app/(auth)/reset/new-password';
import SignIn from '@/app/(auth)/sign-in';
import SignInPhone from '@/app/(auth)/sign-in-phone';
import VerifyCode from '@/app/(auth)/verify-code';
import { recoveryCalls } from '@/lib/auth/recovery';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { session } from '@/lib/auth/session';
import { AppError } from '@/lib/errors';
import { useSignInStore } from '@/stores/sign-in';

// MOD-03-MOB-07: R1–R4, P1 and L3's phone code against a stand-in API and router. The words are
// the catalogue's (boards M-R1, M-R2, M-R3, M-R4, M-P1).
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
jest.mock('@/lib/auth/recovery', () => ({
  ...jest.requireActual('@/lib/auth/recovery'),
  recoveryCalls: {
    startReset: jest.fn(),
    verifyReset: jest.fn(),
    completeReset: jest.fn(),
    startPhone: jest.fn(),
    verifyPhone: jest.fn(),
  },
}));

const calls = jest.mocked(recoveryCalls);
const begin = jest.mocked(session.begin);
const AT = new Date('2026-12-11T10:00:00.000Z').getTime();
const iso = (ms: number) => new Date(AT + ms).toISOString();
const PAIR = {
  token_type: 'Bearer' as const,
  access_token: 'a',
  access_token_expires_at: iso(15 * 60_000),
  refresh_token: 'r',
  refresh_token_expires_at: iso(30 * 86_400_000),
};
const CHALLENGE = '0190f0f0-0000-7000-8000-0000000000c1';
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

beforeEach(() => {
  jest.clearAllMocks();
  begin.mockResolvedValue({
    id: 'm1',
    status: 'active',
    onboarding_step: 10,
    onboarding_completed_at: null,
    locale: 'en',
  });
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useSignInStore.getState().reset();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('the sign-in screens link to R1', () => {
  it("L1's Forgot password opens R1; phone sign-in stays hidden (GAP-MOD03-99)", async () => {
    await render(<SignIn />);
    await fireEvent.press(screen.getByTestId('signIn.forgot'));
    expect(mockRouter.push).toHaveBeenCalledWith('/reset');
    expect(screen.queryByTestId('signIn.phone')).toBeNull();
  });
});

describe('R1 reset your password', () => {
  it('keeps the e-mail from L1 and sends the code', async () => {
    const started = { resend_at: iso(60_000), expires_at: iso(600_000) };
    calls.startReset.mockResolvedValue(started);
    useSignInStore.getState().setEmail('ada@example.test');
    await render(<ResetStart />);
    expect(screen.getByText('Reset your password')).toBeOnTheScreen();
    expect(screen.getByTestId('reset.email').props.value).toBe('ada@example.test');
    expect(screen.queryByText(/Signed up with Google or Apple/)).toBeNull();
    await fireEvent.press(screen.getByTestId('reset.sendCode'));
    expect(calls.startReset).toHaveBeenCalledWith('ada@example.test');
    expect(useSignInStore.getState().recovery.started).toEqual(started);
    expect(mockRouter.push).toHaveBeenCalledWith('/reset/code');
  });

  it('Return in the e-mail field sends the code, as Send code does (P-1447)', async () => {
    calls.startReset.mockResolvedValue({ resend_at: iso(60_000), expires_at: iso(600_000) });
    useSignInStore.getState().setEmail('ada@example.test');
    await render(<ResetStart />);
    const field = screen.getByTestId('reset.email');
    expect(field).toHaveProp('returnKeyType', 'send');
    await fireEvent(field, 'submitEditing');
    expect(calls.startReset).toHaveBeenCalledWith('ada@example.test');
    expect(mockRouter.push).toHaveBeenCalledWith('/reset/code');
  });

  it('Return with no address sends nothing, as Send code is off then (P-1468)', async () => {
    useSignInStore.getState().setEmail('');
    await render(<ResetStart />);
    const field = screen.getByTestId('reset.email');
    await fireEvent.changeText(field, '   ');
    await fireEvent(field, 'submitEditing');
    expect(calls.startReset).not.toHaveBeenCalled();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('a refusal is an assertive alert; back returns to sign in', async () => {
    calls.startReset.mockRejectedValue(refusal('cooldown', { status: 429 }));
    await render(<ResetStart />);
    expect(screen.getByTestId('reset.sendCode').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    await fireEvent.changeText(screen.getByTestId('reset.email'), 'ada@example.test');
    await fireEvent.press(screen.getByTestId('reset.sendCode'));
    expect(screen.getByTestId('reset.error')).toHaveTextContent(
      "We've just sent you a code. Wait a moment before you ask for another.",
    );
    expect(screen.getByTestId('reset.error').props).toMatchObject(assertive);
    expect(mockRouter.push).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('reset.backToSignIn'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('says why a reset that ended at R3 started again, until the next send', async () => {
    calls.startReset.mockResolvedValue({ resend_at: iso(0), expires_at: iso(600_000) });
    useSignInStore.getState().setEmail('ada@example.test');
    useSignInStore.getState().resetEnded('That code has expired. Ask for a new one.');
    await render(<ResetStart />);
    expect(screen.getByTestId('reset.error')).toHaveTextContent(
      'That code has expired. Ask for a new one.',
    );
    await fireEvent.press(screen.getByTestId('reset.sendCode'));
    expect(useSignInStore.getState().recoveryNotice).toBeNull();
  });
});

describe('R2 check your email', () => {
  const open = async () => {
    jest.useFakeTimers({ now: AT });
    useSignInStore
      .getState()
      .resetStarted('ada@example.test', { resend_at: iso(37_000), expires_at: iso(600_000) });
    await render(<ResetCode />);
  };

  it('names the address, waits to resend, and continues with the token', async () => {
    calls.verifyReset.mockResolvedValue({ token: 'rt-1', expiresAt: iso(600_000) });
    await open();
    expect(screen.getByText('Check your email')).toBeOnTheScreen();
    expect(screen.getByTestId('resetCode.sent')).toHaveTextContent(
      'If ada@example.test has an account, a 6-digit code is on its way. It expires in 10 minutes.',
    );
    expect(screen.getByTestId('resetCode.resendIn')).toHaveTextContent('Resend code in 0:37');
    expect(screen.getByTestId('resetCode.resendIn').props.accessibilityLiveRegion).toBeUndefined();
    expect(screen.getByText('Can’t find it?')).toBeOnTheScreen();
    expect(screen.getByTestId('resetCode.submit').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    // Focused on arrival (P-0996): the keyboard is up without a tap on the boxes.
    expect(screen.getByTestId('resetCode.input').props.autoFocus).toBe(true);
    await fireEvent.changeText(screen.getByTestId('resetCode.input'), '730514');
    await fireEvent.press(screen.getByTestId('resetCode.submit'));
    expect(calls.verifyReset).toHaveBeenCalledWith('ada@example.test', '730514');
    expect(useSignInStore.getState().recovery.token).toEqual({
      token: 'rt-1',
      expiresAt: iso(600_000),
    });
    expect(mockRouter.push).toHaveBeenCalledWith('/reset/new-password');
  });

  it("an expired code says the board's words; resend is said once and sends again", async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    calls.verifyReset.mockRejectedValue(refusal('code_expired'));
    calls.startReset.mockResolvedValue({ resend_at: iso(200_000), expires_at: iso(800_000) });
    await open();
    await fireEvent.changeText(screen.getByTestId('resetCode.input'), '730514');
    await fireEvent.press(screen.getByTestId('resetCode.submit'));
    expect(screen.getByTestId('resetCode.error')).toHaveTextContent(
      'That code has expired. Tap “Resend code” and use the newest email.',
    );
    expect(screen.getByTestId('resetCode.error').props).toMatchObject(assertive);
    expect(screen.getByTestId('resetCode.input').props.value).toBe('');
    await act(async () => {
      jest.advanceTimersByTime(38_000);
    });
    expect(announce.mock.calls.filter(([text]) => text === 'Resend code')).toHaveLength(1);
    await fireEvent.press(screen.getByTestId('resetCode.resend'));
    expect(calls.startReset).toHaveBeenCalledWith('ada@example.test');
    expect(screen.queryByTestId('resetCode.error')).toBeNull();
    expect(screen.getByTestId('resetCode.resendIn')).toBeOnTheScreen();
  });

  it('a wrong code and a refused resend use the error wording; change email goes back', async () => {
    calls.verifyReset.mockRejectedValue(refusal('code_wrong'));
    calls.startReset.mockRejectedValue(refusal('rate_limited', { status: 429 }));
    await open();
    await fireEvent.changeText(screen.getByTestId('resetCode.input'), '000000');
    await fireEvent.press(screen.getByTestId('resetCode.submit'));
    expect(screen.getByTestId('resetCode.error')).toHaveTextContent(
      "That code didn't work. Check it and try again.",
    );
    await act(async () => {
      jest.advanceTimersByTime(38_000);
    });
    await fireEvent.press(screen.getByTestId('resetCode.resend'));
    expect(screen.getByTestId('resetCode.error')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('resetCode.changeEmail'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('shows nothing without a reset in progress', async () => {
    await render(<ResetCode />);
    expect(screen.queryByTestId('resetCode')).toBeNull();
  });
});

describe('R3 create a new password', () => {
  const open = async () => {
    useSignInStore.getState().resetVerified({ token: 'rt-1', expiresAt: iso(600_000) });
    await render(<NewPassword />);
  };
  const fill = async (password: string, confirm = password) => {
    await fireEvent.changeText(screen.getByTestId('newPassword.input'), password);
    await fireEvent.changeText(screen.getByTestId('newPassword.confirm'), confirm);
    await fireEvent.press(screen.getByTestId('newPassword.save'));
  };

  it('Return moves to the confirmation, then saves (P-1447)', async () => {
    calls.completeReset.mockResolvedValue(PAIR);
    const focus = jest.spyOn(TextInput.prototype, 'focus');
    await open();
    const first = screen.getByTestId('newPassword.input');
    expect(first).toHaveProp('returnKeyType', 'next');
    await fireEvent.changeText(first, 'Jollof&Rice24');
    await fireEvent(first, 'submitEditing');
    expect(focus).toHaveBeenCalled();
    expect(calls.completeReset).not.toHaveBeenCalled();
    const confirm = screen.getByTestId('newPassword.confirm');
    await fireEvent.changeText(confirm, 'Jollof&Rice24');
    await fireEvent(confirm, 'submitEditing');
    await waitFor(() => expect(calls.completeReset).toHaveBeenCalled());
    focus.mockRestore();
  });

  it('saves, signs this phone in and opens R4; no sign-out switch, rule or meter', async () => {
    calls.completeReset.mockResolvedValue(PAIR);
    await open();
    expect(screen.getByText('Create a new password')).toBeOnTheScreen();
    expect(screen.getByText('Not a common or leaked password')).toBeOnTheScreen();
    expect(screen.queryByText('Sign me out on other devices')).toBeNull();
    expect(screen.queryByText('Letters and numbers')).toBeNull();
    await fill('Suya&Sunsets2026');
    expect(calls.completeReset).toHaveBeenCalledWith('rt-1', 'Suya&Sunsets2026');
    expect(begin).toHaveBeenCalledWith(PAIR);
    expect(useSignInStore.getState().recovery).toEqual({ started: null, token: null });
    expect(useSignInStore.getState().newDevice).toBe(false);
    expect(mockRouter.replace).toHaveBeenCalledWith('/reset/done');
  });

  it('asks for a password, and says when the two differ', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('newPassword.save'));
    expect(screen.getByTestId('newPassword.input.error')).toHaveTextContent('Enter New password.');
    await fireEvent.changeText(screen.getByTestId('newPassword.input'), 'Suya&Sunsets2026');
    expect(screen.queryByTestId('newPassword.input.error')).toBeNull();
    expect(screen.queryByTestId('newPassword.confirm.error')).toBeNull();
    await fireEvent.press(screen.getByTestId('newPassword.save'));
    expect(screen.getByTestId('newPassword.confirm.error')).toHaveTextContent(
      'The two passwords don’t match yet.',
    );
    expect(calls.completeReset).not.toHaveBeenCalled();
  });

  it('the toggle shows both passwords', async () => {
    await open();
    expect(screen.getByTestId('newPassword.confirm').props.secureTextEntry).toBe(true);
    await fireEvent.press(screen.getByTestId('newPassword.toggle'));
    expect(screen.getByTestId('newPassword.input').props.secureTextEntry).toBe(false);
    expect(screen.getByTestId('newPassword.confirm').props.secureTextEntry).toBe(false);
  });

  it.each([
    ['breached', 'This password has appeared in a data breach. Choose a different one.'],
    ['too_short', 'Some details need fixing. Check the highlighted fields and try again.'],
  ] as const)('a %s password is refused on the field', async (code, words) => {
    calls.completeReset.mockRejectedValue(
      // The path `reset/complete` uses (the shared password check).
      refusal('validation', { fields: [{ path: 'password', code, message: 'no' }] }),
    );
    await open();
    await fill('password1');
    expect(screen.getByTestId('newPassword.input.error')).toHaveTextContent(words);
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('P-1189: with the minimum from config, R3 shows it, checks it first, and words a refusal with it', async () => {
    useConfigStore.setState({ config: CONFIG({ config: { 'auth.password_min_length': 10 } }) });
    try {
      await open();
      expect(screen.getByTestId('newPassword.ruleLength')).toHaveTextContent(/10/);
      await fill('short1');
      expect(calls.completeReset).not.toHaveBeenCalled();
      expect(screen.getByTestId('newPassword.input.error')).toHaveTextContent(/10/);
      calls.completeReset.mockRejectedValue(
        refusal('validation', { fields: [{ path: 'password', code: 'too_short', message: 'no' }] }),
      );
      await fill('LongEnough2026!');
      expect(screen.getByTestId('newPassword.input.error')).toHaveTextContent(/10/);
    } finally {
      useConfigStore.setState({ config: null });
    }
  });

  it('a spent token starts again at R1 with the reason', async () => {
    calls.completeReset.mockRejectedValue(refusal('unauthenticated', { status: 401 }));
    await open();
    await fill('Suya&Sunsets2026');
    expect(useSignInStore.getState().recoveryNotice).toBe(
      'That code has expired. Ask for a new one.',
    );
    expect(useSignInStore.getState().recovery.token).toBeNull();
    expect(mockRouter.replace).toHaveBeenCalledWith('/reset');
  });

  it('another refusal is an assertive alert', async () => {
    calls.completeReset.mockRejectedValue(refusal('dependency_unavailable', { status: 503 }));
    await open();
    await fill('Suya&Sunsets2026');
    expect(screen.getByTestId('newPassword.error').props).toMatchObject(assertive);
  });

  it('a session that cannot begin leaves the entry route to decide', async () => {
    calls.completeReset.mockResolvedValue(PAIR);
    begin.mockRejectedValueOnce(refusal('bad_response'));
    await open();
    await fill('Suya&Sunsets2026');
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  it('shows nothing without a reset token', async () => {
    await render(<NewPassword />);
    expect(screen.queryByTestId('newPassword')).toBeNull();
  });
});

describe('R4 password updated', () => {
  it("says the phone's words and continues to L4", async () => {
    await render(<ResetDone />);
    expect(screen.getByText('Password updated')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'You’re signed in on this phone and signed out everywhere else. Use your new password next time.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('resetDone.confirmation')).toHaveTextContent(
      'Confirmation sent to your email',
    );
    await fireEvent.press(screen.getByTestId('resetDone.continue'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/signed-in');
  });
});

describe('P1 sign in with your phone', () => {
  const sent = {
    destination_hint: '+234 ••• ••• 4521',
    resend_at: iso(60_000),
    expires_at: iso(600_000),
    challenge_id: CHALLENGE,
  };

  it('sends the code to the number in E.164 and opens L3', async () => {
    calls.startPhone.mockResolvedValue(sent);
    await render(<SignInPhone />);
    expect(screen.getByText('Sign in with your phone')).toBeOnTheScreen();
    expect(screen.getByTestId('signInPhone.number.hint')).toHaveTextContent(
      'Start with + and your country code.',
    );
    expect(screen.getByText(/Phone sign-in is optional/)).toBeOnTheScreen();
    await fireEvent.changeText(screen.getByTestId('signInPhone.number'), '+44 7700 900123');
    await fireEvent.press(screen.getByTestId('signInPhone.sendCode'));
    expect(calls.startPhone).toHaveBeenCalledWith('+447700900123');
    expect(useSignInStore.getState().phone).toEqual({
      e164: '+447700900123',
      challengeId: CHALLENGE,
    });
    expect(useSignInStore.getState().sent?.channel).toBe('sms');
    expect(mockRouter.push).toHaveBeenCalledWith('/verify-code');
  });

  it('a number without its country code is refused before any call', async () => {
    await render(<SignInPhone />);
    await fireEvent.changeText(screen.getByTestId('signInPhone.number'), '07700 900123');
    await fireEvent.press(screen.getByTestId('signInPhone.sendCode'));
    expect(screen.getByTestId('signInPhone.number.error')).toHaveTextContent(
      "Check Phone number: it isn't in the right format.",
    );
    expect(calls.startPhone).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId('signInPhone.number'), '+234');
    expect(screen.queryByTestId('signInPhone.number.error')).toBeNull();
  });

  it('where phone sign-in is off (feature_disabled) it says so and offers email', async () => {
    calls.startPhone.mockRejectedValue(refusal('feature_disabled', { status: 404 }));
    await render(<SignInPhone />);
    await fireEvent.changeText(screen.getByTestId('signInPhone.number'), '+447700900123');
    await fireEvent.press(screen.getByTestId('signInPhone.sendCode'));
    expect(screen.getByTestId('signInPhone.error')).toHaveTextContent(
      "This isn't available right now.",
    );
    expect(screen.getByTestId('signInPhone.error').props).toMatchObject(assertive);
    expect(mockRouter.push).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('signInPhone.useEmail'));
    expect(mockRouter.back).toHaveBeenCalled();
  });
});

describe("L3 takes P1's code", () => {
  const open = async () => {
    jest.useFakeTimers({ now: AT });
    useSignInStore.getState().phoneCodeSent('+447700900123', {
      destination_hint: '+234 ••• ••• 4521',
      resend_at: iso(42_000),
      expires_at: iso(600_000),
      challenge_id: CHALLENGE,
    });
    await render(<VerifyCode />);
  };

  it('verifies against the challenge; no other way is offered', async () => {
    calls.verifyPhone.mockResolvedValue({ kind: 'signed_in', pair: PAIR, newDevice: true });
    await open();
    expect(screen.getByTestId('verifyCode.sent')).toHaveTextContent(
      'We texted a 6-digit code to +234 ••• ••• 4521. It expires in 10 minutes.',
    );
    expect(screen.queryByTestId('verifyCode.changeMethod')).toBeNull();
    expect(screen.queryByTestId('verifyCode.noText')).toBeNull();
    await fireEvent.changeText(screen.getByTestId('verifyCode.input'), '482913');
    await fireEvent.press(screen.getByTestId('verifyCode.submit'));
    expect(calls.verifyPhone).toHaveBeenCalledWith(CHALLENGE, '482913');
    expect(begin).toHaveBeenCalledWith(PAIR);
    expect(useSignInStore.getState().phone).toBeNull();
    expect(mockRouter.replace).toHaveBeenCalledWith('/signed-in');
  });

  it('a resend asks for the number again and keeps the new challenge', async () => {
    const next = '0190f0f0-0000-7000-8000-0000000000c2';
    calls.startPhone.mockResolvedValue({
      destination_hint: '+234 ••• ••• 4521',
      resend_at: iso(200_000),
      expires_at: iso(800_000),
      challenge_id: next,
    });
    await open();
    await act(async () => {
      jest.advanceTimersByTime(43_000);
    });
    await fireEvent.press(screen.getByTestId('verifyCode.resend'));
    expect(calls.startPhone).toHaveBeenCalledWith('+447700900123');
    expect(useSignInStore.getState().phone?.challengeId).toBe(next);
  });
});

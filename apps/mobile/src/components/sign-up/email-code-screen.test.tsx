import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactNative from 'react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import { session } from '@/lib/auth/session';
import { sendCode, verifyCode } from '@/lib/sign-up/calls';
import { useSignUpStore } from '@/stores/sign-up';
import { EmailCodeScreen } from './email-code-screen';
import { refused } from './test-errors';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => {
  const { Text } = jest.requireActual<typeof ReactNative>('react-native');
  return {
    useRouter: () => mockRouter,
    Redirect: ({ href }: { href: string }) => <Text testID="redirect">{href}</Text>,
  };
});
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }));
jest.mock('@/lib/auth/session', () => ({ session: { begin: jest.fn() } }));
jest.mock('@/lib/sign-up/calls', () => ({
  ...jest.requireActual<object>('@/lib/sign-up/calls'),
  sendCode: jest.fn(() => Promise.resolve()),
  verifyCode: jest.fn(),
}));
const verify = jest.mocked(verifyCode);
const resend = jest.mocked(sendCode);
const begin = jest.mocked(session.begin);

const NOW = Date.parse('2026-12-11T10:00:00.000Z');
const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();
const pair = {
  token_type: 'Bearer' as const,
  access_token: 'a',
  access_token_expires_at: at(900),
  refresh_token: 'r',
  refresh_token_expires_at: at(86_400),
};

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  useSignUpStore.getState().setSent({
    email: 'ada@example.com',
    resendAt: at(48),
    expiresAt: at(600),
    minutes: 10,
  });
});
afterEach(() => {
  jest.useRealTimers();
  useSignUpStore.getState().clear();
});

const typeCode = async (code: string) =>
  fireEvent.changeText(screen.getByTestId('signUpEmailCode.input'), code);
const confirm = async () => fireEvent.press(screen.getByTestId('signUpEmailCode.continue'));

describe('E2 · Confirm your email', () => {
  it('typing: shows the board’s words, the address and the API’s lifetime', async () => {
    await render(<EmailCodeScreen />);

    expect(screen.getByRole('header')).toHaveTextContent('Check your email');
    expect(screen.getByText(/Enter the 6-digit code we sent to/)).toHaveTextContent(
      'Enter the 6-digit code we sent to ada@example.com. It expires in 10 minutes.',
    );
    expect(screen.getByText('ada@example.com').props.className).toContain('font-title');
    expect(screen.getByLabelText('6-digit code from your email')).toBeOnTheScreen();
    expect(screen.getByText('2/10')).toBeOnTheScreen();
    expect(screen.getByText('Can’t find it?')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Check Spam and Promotions, and search for “1minitman”. Pasting the whole code works too.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByRole('link', { name: 'Change email' })).toBeOnTheScreen();
  });

  it('says "minute" for a one-minute lifetime', async () => {
    useSignUpStore.getState().setSent({ ...useSignUpStore.getState().sent!, minutes: 1 });
    await render(<EmailCodeScreen />);
    expect(screen.getByText(/It expires in 1 minute\./)).toBeOnTheScreen();
  });

  it('keeps Confirm off, with the reason, until all six digits are in', async () => {
    await render(<EmailCodeScreen />);
    expect(screen.getByText('Enter all 6 digits to continue')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Confirm email' })).toBeDisabled();

    await typeCode('12345');
    expect(screen.getByRole('button', { name: 'Confirm email' })).toBeDisabled();
    await typeCode('123456');
    expect(screen.queryByText('Enter all 6 digits to continue')).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm email' })).toBeEnabled();
  });

  it('a right code opens the session and goes to the step the API saved', async () => {
    verify.mockResolvedValueOnce({ outcome: 'onboarding', onboarding_step: 3, tokens: pair });
    begin.mockResolvedValueOnce({
      id: '0190a000-0000-7000-8000-000000000352',
      status: 'onboarding',
      onboarding_step: 3,
      onboarding_completed_at: null,
      locale: 'en',
    });
    await render(<EmailCodeScreen />);
    await typeCode('123456');
    await confirm();

    expect(verify).toHaveBeenCalledWith('ada@example.com', '123456');
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/name'));
    expect(begin).toHaveBeenCalledWith(pair);
    expect(useSignUpStore.getState().sent).toBeNull();
  });

  it('goes to the fallback when the saved step has no screen yet', async () => {
    verify.mockResolvedValueOnce({ outcome: 'onboarding', onboarding_step: 2, tokens: pair });
    begin.mockResolvedValueOnce({
      id: '0190a000-0000-7000-8000-000000000352',
      status: 'onboarding',
      onboarding_step: 2,
      onboarding_completed_at: null,
      locale: 'en',
    });
    await render(<EmailCodeScreen />);
    await typeCode('123456');
    await confirm();
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/specs'));
  });

  it('wrong code: shows the tries left from the API and clears the boxes', async () => {
    verify.mockRejectedValueOnce(refused('code_wrong', { triesLeft: 4 }));
    await render(<EmailCodeScreen />);
    await typeCode('111111');
    await confirm();

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'That code isn’t right. Check the newest email and try again. 4 tries left.',
      ),
    );
    expect(screen.getByLabelText('6-digit code from your email').props.value).toBe('');
    await typeCode('2');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('wrong code: says "try" for the last one, and the generic words without a count', async () => {
    verify.mockRejectedValueOnce(refused('code_wrong', { triesLeft: 1 }));
    await render(<EmailCodeScreen />);
    await typeCode('111111');
    await confirm();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/1 try left\.$/));

    verify.mockRejectedValueOnce(refused('code_wrong'));
    await typeCode('222222');
    await confirm();
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        "That code didn't work. Check it and try again.",
      ),
    );
  });

  it('locked: shows the pause and its countdown, and opens again when it ends', async () => {
    verify.mockRejectedValueOnce(refused('locked', { status: 423, until: at(90) }));
    await render(<EmailCodeScreen />);
    await typeCode('111111');
    await confirm();

    const box = await screen.findByTestId('signUpEmailCode.locked');
    expect(box).toHaveTextContent("Let's pause here. Try again after the countdown ends.1:30");
    const timer = screen.getByText('1:30');
    expect(timer.props.accessibilityLabel).toBe('Time until you can try again 1:30');
    expect(timer.props.accessibilityLiveRegion).toBeUndefined();
    expect(screen.getByLabelText('6-digit code from your email').props.editable).toBe(false);

    await act(async () => {
      jest.advanceTimersByTime(91_000);
    });
    expect(screen.queryByTestId('signUpEmailCode.locked')).toBeNull();
    expect(screen.getByLabelText('6-digit code from your email').props.editable).toBe(true);
  });

  it('already registered: the code was right but the address has an account', async () => {
    verify.mockResolvedValueOnce({ outcome: 'account_exists' });
    await render(<EmailCodeScreen />);
    await typeCode('123456');
    await confirm();

    await screen.findByTestId('signUpEmailCode.exists');
    const message = screen.getByTestId('signUpEmailCode.exists.message');
    expect(message).toHaveTextContent(
      'We can’t create a new account with this email. If it’s yours, sign in or reset your password.',
    );
    expect(message.props.accessibilityRole).toBe('alert');
    expect(message.props.accessibilityLiveRegion).toBe('assertive');
    expect(begin).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Confirm email' })).toBeDisabled();
  });

  // P-1013 (TRX-789) M4: the box's Sign in (L1) and Reset password (R1) links are shown and open
  // their screens.
  it('already registered: shows Sign in and Reset password, which open L1 and R1', async () => {
    verify.mockResolvedValueOnce({ outcome: 'account_exists' });
    await render(<EmailCodeScreen />);
    await typeCode('123456');
    await confirm();

    await screen.findByTestId('signUpEmailCode.exists');
    await fireEvent.press(screen.getByTestId('signUpEmailCode.signIn'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/sign-in');
    await fireEvent.press(screen.getByTestId('signUpEmailCode.resetPassword'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/reset');
  });

  it('shows any other refusal in the error module’s words', async () => {
    verify.mockRejectedValueOnce(refused('code_expired', { status: 410 }));
    await render(<EmailCodeScreen />);
    await typeCode('123456');
    await confirm();
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'That code has expired. Ask for a new one.',
      ),
    );
  });

  it('resend countdown: counts down from resend_at, then offers Resend', async () => {
    await render(<EmailCodeScreen />);
    const waiting = screen.getByTestId('signUpEmailCode.resendIn');
    expect(waiting).toHaveTextContent('Resend code in 0:48');
    // A tick is never read out: the countdown is in no live region.
    expect(waiting.props.accessibilityLiveRegion).toBeUndefined();

    await act(async () => {
      jest.advanceTimersByTime(48_000);
    });
    expect(screen.queryByTestId('signUpEmailCode.resendIn')).toBeNull();
    expect(screen.getByRole('link', { name: 'Resend code' })).toBeOnTheScreen();
  });

  it('Resend asks email/start again', async () => {
    useSignUpStore.getState().setSent({ ...useSignUpStore.getState().sent!, resendAt: at(-1) });
    await render(<EmailCodeScreen />);
    await fireEvent.press(screen.getByTestId('signUpEmailCode.resend'));
    expect(resend).toHaveBeenCalledWith('ada@example.com');
  });

  it('a refused Resend waits as long as the API says', async () => {
    useSignUpStore.getState().setSent({ ...useSignUpStore.getState().sent!, resendAt: at(-1) });
    resend.mockRejectedValueOnce(refused('cooldown', { status: 409, until: at(20) }));
    await render(<EmailCodeScreen />);
    await fireEvent.press(screen.getByTestId('signUpEmailCode.resend'));
    expect(await screen.findByText('Resend code in 0:20')).toBeOnTheScreen();
  });

  it('a Resend that fails otherwise says why', async () => {
    useSignUpStore.getState().setSent({ ...useSignUpStore.getState().sent!, resendAt: at(-1) });
    resend.mockRejectedValueOnce(refused('dependency_unavailable', { status: 503 }));
    await render(<EmailCodeScreen />);
    await fireEvent.press(screen.getByTestId('signUpEmailCode.resend'));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        "We can't reach our servers right now. Try again in a moment.",
      ),
    );
  });

  it('Change email goes back to E1, or opens it when there is nothing to go back to', async () => {
    await render(<EmailCodeScreen />);
    await fireEvent.press(screen.getByTestId('signUpEmailCode.changeEmail'));
    expect(mockRouter.back).toHaveBeenCalled();

    mockRouter.canGoBack.mockReturnValue(false);
    await fireEvent.press(screen.getByTestId('signUpEmailCode.changeEmail'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/email');
    mockRouter.canGoBack.mockReturnValue(true);
  });

  it('opens E1 when no code was sent in this session', async () => {
    useSignUpStore.getState().clear();
    await render(<EmailCodeScreen />);
    expect(screen.getByTestId('redirect')).toHaveTextContent('/email');
  });

  describe('what is said out loud (review of pull request 358)', () => {
    const os = Platform.OS;
    let announce: jest.SpyInstance;
    beforeEach(() => {
      announce = jest
        .spyOn(AccessibilityInfo, 'announceForAccessibility')
        .mockImplementation(() => {});
    });
    afterEach(() => {
      Platform.OS = os;
      announce.mockRestore();
    });
    const tick = async (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });

    it('on iOS, a wrong code is announced once, and again only for a new message', async () => {
      Platform.OS = 'ios';
      verify.mockRejectedValueOnce(refused('code_wrong', { triesLeft: 4 }));
      await render(<EmailCodeScreen />);
      await typeCode('111111');
      await confirm();
      await screen.findByTestId('signUpEmailCode.wrong');
      await tick(3_000);
      expect(announce.mock.calls).toEqual([
        ['That code isn’t right. Check the newest email and try again. 4 tries left.'],
      ]);

      verify.mockRejectedValueOnce(refused('code_wrong', { triesLeft: 3 }));
      await typeCode('222222');
      await confirm();
      await waitFor(() =>
        expect(announce).toHaveBeenLastCalledWith(
          'That code isn’t right. Check the newest email and try again. 3 tries left.',
        ),
      );
      expect(announce).toHaveBeenCalledTimes(2);
    });

    it('on Android, a wrong code is an assertive alert and is not announced by hand', async () => {
      Platform.OS = 'android';
      verify.mockRejectedValueOnce(refused('code_wrong', { triesLeft: 4 }));
      await render(<EmailCodeScreen />);
      await typeCode('111111');
      await confirm();
      const wrong = await screen.findByTestId('signUpEmailCode.wrong');
      expect(wrong.props.accessibilityRole).toBe('alert');
      expect(wrong.props.accessibilityLiveRegion).toBe('assertive');
      expect(announce).not.toHaveBeenCalled();
    });

    it('on iOS, other refusals and the boxed states are announced', async () => {
      Platform.OS = 'ios';
      verify.mockRejectedValueOnce(refused('code_expired', { status: 410 }));
      await render(<EmailCodeScreen />);
      await typeCode('123456');
      await confirm();
      await waitFor(() =>
        expect(announce).toHaveBeenLastCalledWith('That code has expired. Ask for a new one.'),
      );

      verify.mockResolvedValueOnce({ outcome: 'account_exists' });
      await typeCode('123456');
      await confirm();
      await waitFor(() =>
        expect(announce).toHaveBeenLastCalledWith(
          'We can’t create a new account with this email. If it’s yours, sign in or reset your password.',
        ),
      );
    });

    it('the lock is said when it starts, its ticks are not, and its end opens Resend', async () => {
      Platform.OS = 'ios';
      verify.mockRejectedValueOnce(refused('locked', { status: 423, until: at(90) }));
      await render(<EmailCodeScreen />);
      await typeCode('111111');
      await confirm();
      await screen.findByTestId('signUpEmailCode.locked');
      expect(announce.mock.calls).toEqual([
        ["Let's pause here. Try again after the countdown ends."],
      ]);

      // The resend wait (48 s) ends inside the lock: nothing is said for it, nor for a tick.
      await tick(60_000);
      expect(announce).toHaveBeenCalledTimes(1);

      await tick(31_000);
      expect(screen.queryByTestId('signUpEmailCode.locked')).toBeNull();
      expect(announce.mock.calls).toEqual([
        ["Let's pause here. Try again after the countdown ends."],
        ['Resend code'],
      ]);
    });

    it('the end of the resend wait is said once, on Android too, and no tick is', async () => {
      Platform.OS = 'android';
      await render(<EmailCodeScreen />);
      await tick(47_000);
      expect(announce).not.toHaveBeenCalled();
      await tick(1_000);
      expect(announce.mock.calls).toEqual([['Resend code']]);
      await tick(5_000);
      expect(announce).toHaveBeenCalledTimes(1);
    });

    it('says nothing on opening when Resend is already open', async () => {
      useSignUpStore.getState().setSent({ ...useSignUpStore.getState().sent!, resendAt: at(-1) });
      await render(<EmailCodeScreen />);
      await tick(5_000);
      expect(announce).not.toHaveBeenCalled();
    });
  });

  it('a right code whose session cannot be opened goes to the entry route to restore it', async () => {
    verify.mockResolvedValueOnce({ outcome: 'onboarding', onboarding_step: 3, tokens: pair });
    begin.mockRejectedValueOnce(refused('no_connection', { status: null, retry: 'backoff' }));
    await render(<EmailCodeScreen />);
    await typeCode('123456');
    await confirm();

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(useSignUpStore.getState().sent).toBeNull();
  });
});

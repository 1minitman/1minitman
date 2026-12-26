import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import SignIn from '@/app/(auth)/sign-in';
import SignInPhone from '@/app/(auth)/sign-in-phone';
import VerifyDevice from '@/app/(auth)/verify-device';
import VerifyCode from '@/app/(auth)/verify-code';
import ResetStart from '@/app/(auth)/reset';
import ResetCode from '@/app/(auth)/reset/code';
import LinkProvider from '@/app/(auth)/link-provider';
import { oauthCalls } from '@/lib/auth/oauth';
import { providerTokens } from '@/lib/auth/provider-tokens';
import { recoveryCalls } from '@/lib/auth/recovery';
import { SIGN_IN_LINKS } from '@/lib/auth/sign-in-links';
import { signInCalls } from '@/lib/auth/sign-in';
import { AppError } from '@/lib/errors';
import { useSignInStore } from '@/stores/sign-in';

// P-1012 (TRX-788): L1's refusals that carry more than a message: a 429's wait (X1) and a 422's
// field errors (X2). Against a stand-in API and router, as sign-in-screens.test.tsx.
const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/auth/provider-tokens', () => ({ providerTokens: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ session: { begin: jest.fn() } }));
jest.mock('@/lib/auth/device', () => ({ deviceDetails: jest.fn(() => ({ model: 'iPhone 15' })) }));
jest.mock('@/lib/auth/oauth', () => ({
  ...jest.requireActual('@/lib/auth/oauth'),
  oauthCalls: { signIn: jest.fn(), startLinkCode: jest.fn(), link: jest.fn() },
}));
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
jest.mock('@/lib/auth/sign-in', () => ({
  ...jest.requireActual('@/lib/auth/sign-in'),
  signInCalls: { login: jest.fn(), startDevice: jest.fn(), verifyDevice: jest.fn() },
}));

const login = jest.mocked(signInCalls).login;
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

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useSignInStore.getState().reset();
});
afterEach(() => jest.useRealTimers());

const fillAndSubmit = async () => {
  await fireEvent.changeText(screen.getByTestId('signIn.email'), 'ada@example.test');
  await fireEvent.changeText(screen.getByTestId('signIn.password'), 'Jollof&Rice24');
  await fireEvent.press(screen.getByTestId('signIn.submit'));
};

describe('L1 refusals (P-1012)', () => {
  it('a 429 says how long to wait and keeps Sign in off until then', async () => {
    jest.useFakeTimers();
    login.mockRejectedValueOnce(refusal('rate_limited', { status: 429, retryAfterSeconds: 30 }));
    await render(<SignIn />);
    await fillAndSubmit();
    const text = String(screen.getByTestId('signIn.error').props.children);
    expect(text).toContain('30');
    expect(text).not.toContain('{seconds}');
    expect(screen.getByTestId('signIn.submit')).toBeDisabled();
    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    expect(screen.getByTestId('signIn.submit')).toBeEnabled();
  });

  it('a 422 shows its field errors on the fields; editing clears them', async () => {
    login.mockRejectedValueOnce(
      refusal('validation', {
        status: 422,
        fields: [{ path: 'email', code: 'invalid_format', message: 'x' }] as AppError['fields'],
      }),
    );
    await render(<SignIn />);
    await fillAndSubmit();
    expect(screen.getByTestId('signIn.email.error')).toBeOnTheScreen();
    await fireEvent.changeText(screen.getByTestId('signIn.email'), 'ada@example.test');
    expect(screen.queryByTestId('signIn.email.error')).toBeNull();
  });
});

describe('P1 refusals (P-1012)', () => {
  const startPhone = jest.mocked(recoveryCalls).startPhone;
  const fillAndSend = async () => {
    await fireEvent.changeText(screen.getByTestId('signInPhone.number'), '+44 7700 900123');
    await fireEvent.press(screen.getByTestId('signInPhone.sendCode'));
  };

  it("a 422 on the number shows on the number's field", async () => {
    startPhone.mockRejectedValueOnce(
      refusal('validation', {
        status: 422,
        fields: [{ path: 'e164', code: 'voip_blocked', message: 'x' }] as AppError['fields'],
      }),
    );
    await render(<SignInPhone />);
    await fillAndSend();
    expect(screen.getByTestId('signInPhone.number.error')).toBeOnTheScreen();
  });

  it('a 429 holds Send code until the wait is over', async () => {
    jest.useFakeTimers();
    startPhone.mockRejectedValueOnce(
      refusal('rate_limited', { status: 429, retryAfterSeconds: 5 }),
    );
    await render(<SignInPhone />);
    await fillAndSend();
    expect(screen.getByTestId('signInPhone.sendCode')).toBeDisabled();
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    expect(screen.getByTestId('signInPhone.sendCode')).toBeEnabled();
  });
});

describe('L2 refusals (P-1012)', () => {
  const startDevice = jest.mocked(signInCalls).startDevice;
  const pending = () =>
    useSignInStore.getState().confirmDevice({ token: 'p1', expiresAt: 'x', channels: ['email'] });

  it('a pause opens X1, as on L1', async () => {
    pending();
    startDevice.mockRejectedValueOnce(
      refusal('locked', { status: 423, until: '2026-12-25T12:15:00.000Z' }),
    );
    await render(<VerifyDevice />);
    await fireEvent.press(screen.getByTestId('verifyDevice.sendCode'));
    expect(useSignInStore.getState().lockedUntil).toBe('2026-12-25T12:15:00.000Z');
    expect(mockRouter.replace).toHaveBeenCalledWith('/locked');
  });

  it('a cooldown draws its countdown and holds Send code until it ends', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00.000Z') });
    pending();
    startDevice.mockRejectedValueOnce(
      refusal('cooldown', { status: 409, until: '2026-12-25T12:00:45.000Z' }),
    );
    await render(<VerifyDevice />);
    await fireEvent.press(screen.getByTestId('verifyDevice.sendCode'));
    expect(screen.getByTestId('verifyDevice.wait.timer')).toHaveTextContent('0:45');
    expect(screen.getByTestId('verifyDevice.sendCode')).toBeDisabled();
    await act(async () => {
      jest.advanceTimersByTime(45_000);
    });
    expect(screen.queryByTestId('verifyDevice.wait')).toBeNull();
    expect(screen.getByTestId('verifyDevice.sendCode')).toBeEnabled();
  });
});

describe('R1 refusals (P-1012)', () => {
  it('a cooldown draws its countdown and holds Send code until it ends', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00.000Z') });
    jest
      .mocked(recoveryCalls)
      .startReset.mockRejectedValueOnce(
        refusal('cooldown', { status: 409, until: '2026-12-25T12:01:05.000Z' }),
      );
    await render(<ResetStart />);
    await fireEvent.changeText(screen.getByTestId('reset.email'), 'ada@example.test');
    await fireEvent.press(screen.getByTestId('reset.sendCode'));
    expect(screen.getByTestId('reset.wait.timer')).toHaveTextContent('1:05');
    expect(screen.getByTestId('reset.sendCode')).toBeDisabled();
    await act(async () => {
      jest.advanceTimersByTime(65_000);
    });
    expect(screen.getByTestId('reset.sendCode')).toBeEnabled();
  });
});

describe('S1 refusals (P-1012)', () => {
  afterEach(() => {
    delete SIGN_IN_LINKS.google;
    delete SIGN_IN_LINKS.apple;
  });

  it('a 429 from the provider sign-in holds Google and Apple until the wait is over', async () => {
    jest.useFakeTimers();
    SIGN_IN_LINKS.google = 'provider';
    SIGN_IN_LINKS.apple = 'provider';
    jest.mocked(providerTokens).mockResolvedValue({ idToken: 'id-token', nonce: 'n'.repeat(64) });
    jest
      .mocked(oauthCalls)
      .signIn.mockRejectedValueOnce(refusal('rate_limited', { status: 429, retryAfterSeconds: 8 }));
    await render(<SignIn />);
    await act(async () => fireEvent.press(screen.getByTestId('signIn.google')));
    expect(screen.getByTestId('signIn.google')).toBeDisabled();
    expect(screen.getByTestId('signIn.apple')).toBeDisabled();
    await act(async () => {
      jest.advanceTimersByTime(8_000);
    });
    expect(screen.getByTestId('signIn.google')).toBeEnabled();
  });
});

describe('L3 refusals (P-1012)', () => {
  const calls = jest.mocked(signInCalls);
  const sentAt = (resendAt: string) => {
    const store = useSignInStore.getState();
    store.confirmDevice({ token: 'p1', expiresAt: 'x', channels: ['email'] });
    useSignInStore.getState().codeSent('email', {
      destination_hint: 'a•••@example.test',
      resend_at: resendAt,
      expires_at: '2026-12-25T12:10:00.000Z',
    });
  };

  it('a pause after wrong codes opens X1, as on L1', async () => {
    sentAt('2026-12-25T11:00:00.000Z');
    calls.verifyDevice.mockRejectedValueOnce(
      refusal('locked', { status: 423, until: '2026-12-25T12:15:00.000Z' }),
    );
    await render(<VerifyCode />);
    await fireEvent.changeText(screen.getByTestId('verifyCode.input'), '123456');
    await act(async () => fireEvent.press(screen.getByTestId('verifyCode.submit')));
    expect(useSignInStore.getState().lockedUntil).toBe('2026-12-25T12:15:00.000Z');
    expect(mockRouter.replace).toHaveBeenCalledWith('/locked');
  });

  it("a refused resend moves the resend countdown to the server's time", async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00.000Z') });
    sentAt('2026-12-25T11:59:00.000Z');
    calls.startDevice.mockRejectedValueOnce(
      refusal('cooldown', { status: 409, until: '2026-12-25T12:00:40.000Z' }),
    );
    await render(<VerifyCode />);
    await act(async () => fireEvent.press(screen.getByTestId('verifyCode.resend')));
    expect(screen.getByTestId('verifyCode.resendIn')).toHaveTextContent(/0:40/);
    expect(screen.queryByTestId('verifyCode.error')).toBeNull();
  });
});

describe('R2 refusals (P-1012)', () => {
  const recovery = jest.mocked(recoveryCalls);
  const started = (resendAt: string) =>
    useSignInStore.getState().resetStarted('ada@example.test', {
      resend_at: resendAt,
      expires_at: '2026-12-25T12:10:00.000Z',
    });

  it('a wrong code says how many tries are left', async () => {
    started('2026-12-25T11:00:00.000Z');
    recovery.verifyReset.mockRejectedValueOnce(
      refusal('code_wrong', { status: 401, triesLeft: 2 }),
    );
    await render(<ResetCode />);
    await fireEvent.changeText(screen.getByTestId('resetCode.input'), '123456');
    await act(async () => fireEvent.press(screen.getByTestId('resetCode.submit')));
    expect(screen.getByTestId('resetCode.error')).toHaveTextContent(/2 tries left/);
  });

  it('a pause is counted down and holds Continue; a refused resend moves its countdown', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00.000Z') });
    started('2026-12-25T11:59:00.000Z');
    recovery.verifyReset.mockRejectedValueOnce(
      refusal('locked', { status: 423, until: '2026-12-25T12:00:50.000Z' }),
    );
    recovery.startReset.mockRejectedValueOnce(
      refusal('rate_limited', { status: 429, retryAfterSeconds: 70 }),
    );
    await render(<ResetCode />);
    await fireEvent.changeText(screen.getByTestId('resetCode.input'), '123456');
    await act(async () => fireEvent.press(screen.getByTestId('resetCode.submit')));
    expect(screen.getByTestId('resetCode.wait.timer')).toHaveTextContent('0:50');
    await fireEvent.changeText(screen.getByTestId('resetCode.input'), '654321');
    expect(screen.getByTestId('resetCode.submit')).toBeDisabled();
    await act(async () => fireEvent.press(screen.getByTestId('resetCode.resend')));
    expect(screen.getByTestId('resetCode.resendIn')).toHaveTextContent(/1:10/);
  });
});

describe('S2 refusals (P-1012)', () => {
  const oauth = jest.mocked(oauthCalls);
  const link = () =>
    useSignInStore.getState().linkProvider('google', {
      kind: 'link_required',
      linkToken: 'link-1',
      expiresAt: '2026-12-25T12:15:00.000Z',
      emailHint: 'a•••@example.test',
      proofs: ['password', 'code'],
    });

  it('a pause opens X1, as on L1', async () => {
    link();
    oauth.link.mockRejectedValueOnce(
      refusal('locked', { status: 423, until: '2026-12-25T12:15:00.000Z' }),
    );
    await render(<LinkProvider />);
    await fireEvent.changeText(screen.getByTestId('linkProvider.password'), 'Jollof&Rice24');
    await act(async () => fireEvent.press(screen.getByTestId('linkProvider.confirm')));
    expect(useSignInStore.getState().lockedUntil).toBe('2026-12-25T12:15:00.000Z');
    expect(mockRouter.replace).toHaveBeenCalledWith('/locked');
  });

  it('a cooldown on the e-mailed code is counted down and holds both actions', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00.000Z') });
    link();
    oauth.startLinkCode.mockRejectedValueOnce(
      refusal('cooldown', { status: 409, until: '2026-12-25T12:00:30.000Z' }),
    );
    await render(<LinkProvider />);
    await act(async () => fireEvent.press(screen.getByTestId('linkProvider.emailCode')));
    expect(screen.getByTestId('linkProvider.wait.timer')).toHaveTextContent('0:30');
    expect(screen.getByTestId('linkProvider.confirm')).toBeDisabled();
    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    expect(screen.getByTestId('linkProvider.confirm')).toBeEnabled();
  });
});

describe('a sign-in that can no longer finish (P-1028, TRX-804, M5)', () => {
  const calls = jest.mocked(signInCalls);
  const oauth = jest.mocked(oauthCalls);
  const deviceCodeSent = () => {
    useSignInStore.getState().confirmDevice({ token: 'p1', expiresAt: 'x', channels: ['email'] });
    useSignInStore.getState().codeSent('email', {
      destination_hint: 'a•••@example.test',
      resend_at: '2026-12-25T11:00:00.000Z',
      expires_at: '2099-12-25T12:10:00.000Z',
    });
  };

  it('L2: a spent pending token starts again at L1, which says why', async () => {
    useSignInStore.getState().confirmDevice({ token: 'p1', expiresAt: 'x', channels: ['email'] });
    calls.startDevice.mockRejectedValueOnce(refusal('unauthenticated'));
    await render(<VerifyDevice />);
    await fireEvent.press(screen.getByTestId('verifyDevice.sendCode'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/sign-in');
    expect(useSignInStore.getState().pending).toBeNull();
    expect(useSignInStore.getState().signInNotice).toEqual(expect.any(String));
  });

  it('L3: an expired code stays here: the OTP is cleared, the sign-in kept, Resend asks again (coordinator ruling)', async () => {
    deviceCodeSent();
    calls.verifyDevice.mockRejectedValueOnce(refusal('code_expired', { status: 410 }));
    await render(<VerifyCode />);
    await fireEvent.changeText(screen.getByTestId('verifyCode.input'), '123456');
    await act(async () => fireEvent.press(screen.getByTestId('verifyCode.submit')));
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(screen.getByTestId('verifyCode.error')).toBeOnTheScreen();
    expect(screen.getByTestId('verifyCode.input').props.value).toBe('');
    const state = useSignInStore.getState();
    expect(state.pending).not.toBeNull();
    expect(state.signInNotice).toBeNull();
    expect(screen.getByTestId('verifyCode.resend')).toBeOnTheScreen();
  });

  it('L3: a spent pending token on resend starts again at L1', async () => {
    deviceCodeSent();
    calls.startDevice.mockRejectedValueOnce(refusal('unauthenticated'));
    await render(<VerifyCode />);
    await act(async () => fireEvent.press(screen.getByTestId('verifyCode.resend')));
    expect(mockRouter.replace).toHaveBeenCalledWith('/sign-in');
    expect(useSignInStore.getState().pending).toBeNull();
  });

  it('L3: a phone sign-in whose challenge is spent (401) starts again at P1, which says why', async () => {
    useSignInStore.getState().phoneCodeSent('+447700900123', {
      challenge_id: 'ch-1',
      destination_hint: '•••123',
      resend_at: '2026-12-25T11:00:00.000Z',
      expires_at: '2099-12-25T12:10:00.000Z',
    });
    jest.mocked(recoveryCalls).verifyPhone.mockRejectedValueOnce(refusal('unauthenticated'));
    await render(<VerifyCode />);
    await fireEvent.changeText(screen.getByTestId('verifyCode.input'), '123456');
    await act(async () => fireEvent.press(screen.getByTestId('verifyCode.submit')));
    expect(mockRouter.replace).toHaveBeenCalledWith('/sign-in-phone');
    expect(useSignInStore.getState().phone).toBeNull();
    expect(useSignInStore.getState().signInNotice).toEqual(expect.any(String));
  });

  it('S2: a spent link token starts again at L1, where Google and Apple ask again', async () => {
    useSignInStore.getState().linkProvider('google', {
      kind: 'link_required',
      linkToken: 'link-1',
      expiresAt: '2026-12-25T12:15:00.000Z',
      emailHint: 'a•••@example.test',
      proofs: ['password', 'code'],
    });
    oauth.link.mockRejectedValueOnce(refusal('unauthenticated'));
    await render(<LinkProvider />);
    await fireEvent.changeText(screen.getByTestId('linkProvider.password'), 'Jollof&Rice24');
    await act(async () => fireEvent.press(screen.getByTestId('linkProvider.confirm')));
    expect(mockRouter.replace).toHaveBeenCalledWith('/sign-in');
    expect(useSignInStore.getState().providerLink).toBeNull();
    expect(useSignInStore.getState().signInNotice).toEqual(expect.any(String));
  });

  it('S2: an expired code stays here with the code cleared; the member asks for another', async () => {
    useSignInStore.getState().linkProvider('google', {
      kind: 'link_required',
      linkToken: 'link-1',
      expiresAt: '2026-12-25T12:15:00.000Z',
      emailHint: 'a•••@example.test',
      proofs: ['code'],
    });
    oauth.startLinkCode.mockResolvedValueOnce({
      destination_hint: 'a•••@example.test',
      resend_at: '2026-12-25T11:00:00.000Z',
      expires_at: '2099-12-25T12:10:00.000Z',
    } as never);
    oauth.link.mockRejectedValueOnce(refusal('code_expired', { status: 410 }));
    await render(<LinkProvider />);
    await act(async () => fireEvent.press(screen.getByTestId('linkProvider.emailCode')));
    await fireEvent.changeText(screen.getByTestId('linkProvider.code'), '482913');
    await act(async () => fireEvent.press(screen.getByTestId('linkProvider.confirm')));
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(useSignInStore.getState().providerLink).not.toBeNull();
    expect(screen.getByTestId('linkProvider.error')).toBeOnTheScreen();
    expect(screen.getByTestId('linkProvider.code').props.value).toBe('');
  });

  it('the notice on L1 goes at the next try', async () => {
    useSignInStore.getState().signInEnded('That code has expired.');
    calls.login.mockReturnValueOnce(new Promise(() => undefined));
    await render(<SignIn />);
    expect(screen.getByTestId('signIn.error')).toHaveTextContent('That code has expired.');
    await fillAndSubmit();
    expect(screen.queryByTestId('signIn.error')).toBeNull();
  });

  it('P1 says why a phone sign-in started again there', async () => {
    useSignInStore.getState().signInEnded('That code has expired.');
    await render(<SignInPhone />);
    expect(screen.getByTestId('signInPhone.error')).toHaveTextContent('That code has expired.');
  });
});

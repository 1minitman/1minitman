import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import LinkProvider from '@/app/(auth)/link-provider';
import ProviderNotLinked from '@/app/(auth)/provider-not-linked';
import SignIn from '@/app/(auth)/sign-in';
import { oauthCalls, type ProviderToken } from '@/lib/auth/oauth';
import { providerTokens } from '@/lib/auth/provider-tokens';
import { session } from '@/lib/auth/session';
import { SIGN_IN_LINKS } from '@/lib/auth/sign-in-links';
import { AppError } from '@/lib/errors';
import { useSignInStore } from '@/stores/sign-in';

// MOD-03-MOB-04: S1 over L1, S2 and S1·E against a stand-in API, token source and router, in the
// catalogue's words (boards M-S1, M-S2, M-S1E). L1's provider buttons show only once listed.
const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/auth/session', () => ({ session: { begin: jest.fn() } }));
jest.mock('@/lib/auth/provider-tokens', () => ({ providerTokens: jest.fn() }));
jest.mock('@/lib/auth/oauth', () => ({
  ...jest.requireActual('@/lib/auth/oauth'),
  oauthCalls: { signIn: jest.fn(), startLinkCode: jest.fn(), link: jest.fn() },
}));

const tokens = jest.mocked(providerTokens);
const calls = jest.mocked(oauthCalls);
const begin = jest.mocked(session.begin);
const TOKEN: ProviderToken = { idToken: 'id-token', nonce: 'n'.repeat(64) };
const PAIR = {
  token_type: 'Bearer' as const,
  access_token: 'a',
  access_token_expires_at: '2026-12-12T10:15:00.000Z',
  refresh_token: 'r',
  refresh_token_expires_at: '2027-01-12T10:00:00.000Z',
};
const LINK = {
  kind: 'link_required' as const,
  linkToken: 'link-1',
  expiresAt: '2026-12-12T10:15:00.000Z',
  emailHint: 'a•••@example.test',
  proofs: ['password', 'code'] as ('password' | 'code')[],
};
const refusal = (reason: string) =>
  new AppError({
    reason,
    status: 401,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  begin.mockResolvedValue({
    id: 'm1',
    status: 'active',
    onboarding_step: 10,
    onboarding_completed_at: null,
    locale: 'en',
  });
  tokens.mockResolvedValue(TOKEN);
  useSignInStore.getState().reset();
  for (const key of Object.keys(SIGN_IN_LINKS)) {
    if (key === 'google' || key === 'apple') delete SIGN_IN_LINKS[key];
  }
});

const openL1 = async () => {
  SIGN_IN_LINKS.google = 'provider';
  SIGN_IN_LINKS.apple = 'provider';
  await render(<SignIn />);
};

describe('L1 with Google and Apple listed', () => {
  it('stay hidden while unlisted', async () => {
    await render(<SignIn />);
    expect(screen.queryByTestId('signIn.google')).toBeNull();
    expect(screen.queryByTestId('signIn.apple')).toBeNull();
  });

  it('S1 shows while the sheet is open; a sign-in opens L4', async () => {
    let give!: (token: ProviderToken) => void;
    tokens.mockReturnValue(
      new Promise((resolve) => {
        give = resolve;
      }),
    );
    calls.signIn.mockResolvedValue({ kind: 'signed_in', pair: PAIR, newDevice: false });
    await openL1();
    await fireEvent.press(screen.getByTestId('signIn.google'));
    expect(screen.getByText('Finishing with Google…')).toBeOnTheScreen();
    expect(
      screen.getByText('Complete the Google sign-in window. We’ll bring you straight back here.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('We never see your Google password')).toBeOnTheScreen();
    await act(async () => give(TOKEN));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/signed-in'));
    expect(calls.signIn).toHaveBeenCalledWith('google', TOKEN, { intent: 'sign_in', locale: 'en' });
    expect(begin).toHaveBeenCalledWith(PAIR);
    expect(screen.queryByTestId('providerSheet')).toBeNull();
  });

  it('Cancel closes S1 and a late answer is ignored', async () => {
    let give!: (token: ProviderToken) => void;
    tokens.mockReturnValue(
      new Promise((resolve) => {
        give = resolve;
      }),
    );
    await openL1();
    await fireEvent.press(screen.getByTestId('signIn.apple'));
    await fireEvent.press(screen.getByTestId('providerSheet.cancel'));
    expect(screen.queryByTestId('providerSheet')).toBeNull();
    await act(async () => give(TOKEN));
    expect(calls.signIn).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('Cancel while the API is answering: the late answer is ignored too', async () => {
    let answer!: (result: { kind: 'not_linked' }) => void;
    calls.signIn.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await openL1();
    await fireEvent.press(screen.getByTestId('signIn.google'));
    await waitFor(() => expect(calls.signIn).toHaveBeenCalled());
    await fireEvent.press(screen.getByTestId('providerSheet.cancel'));
    await act(async () => answer({ kind: 'not_linked' }));
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(useSignInStore.getState().notLinked).toBeNull();
  });

  it('a closed provider sheet changes nothing', async () => {
    tokens.mockResolvedValue(null);
    await openL1();
    await fireEvent.press(screen.getByTestId('signIn.apple'));
    await waitFor(() => expect(screen.queryByTestId('providerSheet')).toBeNull());
    expect(calls.signIn).not.toHaveBeenCalled();
  });

  it.each([
    ['link_required', LINK, '/link-provider'],
    ['not_linked', { kind: 'not_linked' as const }, '/provider-not-linked'],
    [
      'confirm_device',
      {
        kind: 'confirm_device' as const,
        pendingToken: 'p1',
        pendingExpiresAt: '2026-12-12T10:15:00.000Z',
        channels: ['email' as const],
      },
      '/verify-device',
    ],
  ])('%s opens its screen', async (_name, result, route) => {
    calls.signIn.mockResolvedValue(result);
    await openL1();
    await fireEvent.press(screen.getByTestId('signIn.google'));
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith(route));
  });

  it('a refusal is an assertive alert; a session that cannot begin goes to the start', async () => {
    calls.signIn.mockRejectedValueOnce(refusal('rate_limited'));
    await openL1();
    await fireEvent.press(screen.getByTestId('signIn.google'));
    await waitFor(() => expect(screen.getByTestId('signIn.error')).toBeOnTheScreen());
    expect(screen.getByTestId('signIn.error').props.accessibilityLiveRegion).toBe('assertive');
    calls.signIn.mockResolvedValueOnce({ kind: 'signed_in', pair: PAIR, newDevice: true });
    begin.mockRejectedValueOnce(refusal('bad_response'));
    await fireEvent.press(screen.getByTestId('signIn.google'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'));
  });
});

describe('S2 link to your account', () => {
  const open = async (proofs: ('password' | 'code')[] = ['password', 'code']) => {
    useSignInStore.getState().linkProvider('google', { ...LINK, proofs });
    await render(<LinkProvider />);
  };

  it('shows the board, links with the password and signs in', async () => {
    calls.link.mockResolvedValue({ kind: 'signed_in', pair: PAIR, newDevice: true });
    await open();
    expect(screen.getByText('Link Google to your account?')).toBeOnTheScreen();
    expect(screen.getByTestId('linkProvider.body')).toHaveTextContent(
      /a•••@example.test already has/,
    );
    expect(screen.getByText(/We always ask before linking/)).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('linkProvider.confirm'));
    expect(screen.getByTestId('linkProvider.password.error')).toHaveTextContent(
      'Enter 1minitman password.',
    );
    await fireEvent.changeText(screen.getByTestId('linkProvider.password'), 'Jollof&Rice24');
    await fireEvent.press(screen.getByTestId('linkProvider.confirm'));
    expect(calls.link).toHaveBeenCalledWith('link-1', { password: 'Jollof&Rice24' });
    expect(mockRouter.replace).toHaveBeenCalledWith('/signed-in');
  });

  it('a wrong password says so on the field; Not now goes back', async () => {
    calls.link.mockRejectedValue(refusal('invalid_credentials'));
    await open();
    await fireEvent.changeText(screen.getByTestId('linkProvider.password'), 'nope');
    await fireEvent.press(screen.getByTestId('linkProvider.confirm'));
    expect(screen.getByTestId('linkProvider.password.error')).toBeOnTheScreen();
    expect(screen.getByTestId('linkProvider.password').props.value).toBe('');
    await fireEvent.press(screen.getByTestId('linkProvider.notNow'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('by a code by e-mail instead; the device may need confirming first', async () => {
    calls.startLinkCode.mockResolvedValue({
      destination_hint: 'a•••',
      resend_at: '2026-12-12T10:01:00.000Z',
      expires_at: '2026-12-12T10:10:00.000Z',
    });
    calls.link.mockResolvedValue({
      kind: 'confirm_device',
      pendingToken: 'p1',
      pendingExpiresAt: '2026-12-12T10:15:00.000Z',
      channels: ['email'],
    });
    await open();
    await fireEvent.press(screen.getByTestId('linkProvider.emailCode'));
    expect(calls.startLinkCode).toHaveBeenCalledWith('link-1');
    expect(screen.queryByTestId('linkProvider.password')).toBeNull();
    expect(screen.getByTestId('linkProvider.confirm').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    // Focused once shown (P-0996): the keyboard is up without a tap on the boxes.
    expect(screen.getByTestId('linkProvider.code').props.autoFocus).toBe(true);
    await fireEvent.changeText(screen.getByTestId('linkProvider.code'), '482913');
    await fireEvent.press(screen.getByTestId('linkProvider.confirm'));
    expect(calls.link).toHaveBeenCalledWith('link-1', { code: '482913' });
    expect(mockRouter.push).toHaveBeenCalledWith('/verify-device');
  });

  it('a code only, when the account has no password; a refused send is an alert', async () => {
    calls.startLinkCode.mockRejectedValue(refusal('cooldown'));
    await open(['code']);
    expect(screen.queryByTestId('linkProvider.password')).toBeNull();
    await fireEvent.press(screen.getByTestId('linkProvider.emailCode'));
    expect(screen.getByTestId('linkProvider.error').props.accessibilityLiveRegion).toBe(
      'assertive',
    );
  });

  it('shows nothing without a link in progress', async () => {
    await render(<LinkProvider />);
    expect(screen.queryByTestId('linkProvider')).toBeNull();
  });
});

describe('S1·E no account uses this login', () => {
  it('offers e-mail, or another account of the provider; sign-up waits (GAP-MOD03-107)', async () => {
    calls.signIn.mockResolvedValue(LINK);
    useSignInStore.getState().providerNotLinked('apple');
    await render(<ProviderNotLinked />);
    expect(screen.getByText('No account uses this Apple login')).toBeOnTheScreen();
    expect(
      screen.getByText(/Sign in with the email you joined with, then link Apple/),
    ).toBeOnTheScreen();
    expect(screen.getByText('Why we ask')).toBeOnTheScreen();
    expect(screen.queryByText(/join with/)).toBeNull();
    await fireEvent.press(screen.getByTestId('providerNotLinked.useEmail'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/sign-in');
    // Another try that finds an account to link opens S2 (and leaves this screen).
    await fireEvent.press(screen.getByTestId('providerNotLinked.tryAnother'));
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/link-provider'));
    expect(tokens).toHaveBeenCalledWith('apple');
  });

  it('a refusal on another try is an alert; nothing shows without a provider', async () => {
    calls.signIn.mockRejectedValue(refusal('dependency_unavailable'));
    useSignInStore.getState().providerNotLinked('google');
    const view = await render(<ProviderNotLinked />);
    await fireEvent.press(screen.getByTestId('providerNotLinked.tryAnother'));
    await waitFor(() => expect(screen.getByTestId('providerNotLinked.error')).toBeOnTheScreen());
    view.unmount();
    useSignInStore.getState().reset();
    await render(<ProviderNotLinked />);
    expect(screen.queryByTestId('providerNotLinked')).toBeNull();
  });
});

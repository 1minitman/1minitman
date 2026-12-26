import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactNative from 'react-native';
import { sendCode } from '@/lib/sign-up/calls';
import { useSignUpStore } from '@/stores/sign-up';
import { EmailScreen } from './email-screen';
import { refused, validation } from './test-errors';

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
jest.mock('@/lib/sign-up/calls', () => ({ sendCode: jest.fn(() => Promise.resolve()) }));
const send = jest.mocked(sendCode);

afterEach(() => useSignUpStore.getState().clear());

const type = async (value: string) =>
  fireEvent.changeText(screen.getByTestId('signUpEmail.input'), value);
const press = async () => fireEvent.press(screen.getByTestId('signUpEmail.continue'));

describe('E1 · Your email', () => {
  it('ready: shows the board’s words, the progress and the autofill hints', async () => {
    await render(<EmailScreen />);

    expect(screen.getByTestId('signUpEmail')).toBeOnTheScreen();
    expect(screen.getByRole('header')).toHaveTextContent('What’s your email?');
    expect(
      screen.getByText('We’ll send a code to confirm it. It’s never shown on your profile.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('ACCOUNT')).toBeOnTheScreen();
    expect(screen.getByText('1/10')).toBeOnTheScreen();
    expect(
      screen.getByText('We use it for sign-in, security alerts and receipts. No spam.'),
    ).toBeOnTheScreen();
    const input = screen.getByLabelText('Email');
    expect(input.props.autoComplete).toBe('email');
    expect(input.props.keyboardType).toBe('email-address');
    expect(screen.getByRole('button', { name: 'Send code' })).toBeOnTheScreen();
  });

  it('sends the code and opens E2', async () => {
    await render(<EmailScreen />);
    await type('ada@example.com');
    await press();

    expect(send).toHaveBeenCalledWith('ada@example.com');
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/email/confirm'));
  });

  it('sends with the return key too', async () => {
    await render(<EmailScreen />);
    await type('ada@example.com');
    await fireEvent(screen.getByTestId('signUpEmail.input'), 'submitEditing');
    expect(send).toHaveBeenCalledWith('ada@example.com');
  });

  it('checks the shape before sending, and clears the message on the next edit', async () => {
    await render(<EmailScreen />);
    await type('ada@example');
    await press();

    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      "Check Email: it isn't in the right format.",
    );
    await type('ada@example.com');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('temporary email: a disposable domain gets the board’s message', async () => {
    send.mockRejectedValueOnce(validation('email', 'disposable_email'));
    await render(<EmailScreen />);
    await type('ada@mailinator.com');
    await press();

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Temporary email addresses can’t be used. Please use an email you’ll keep.',
      ),
    );
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('shows the format message when the API finds the address malformed', async () => {
    send.mockRejectedValueOnce(validation('email', 'invalid_format'));
    await render(<EmailScreen />);
    await type('ada@example.com');
    await press();
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        "Check Email: it isn't in the right format.",
      ),
    );
  });

  it('shows any other refusal in the error module’s words, with the wait filled in', async () => {
    send.mockRejectedValueOnce(refused('rate_limited', { retryAfterSeconds: 30 }));
    await render(<EmailScreen />);
    await type('ada@example.com');
    await press();
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        "That's a lot of tries. Wait 30 seconds and try again.",
      ),
    );
  });

  it('a cooldown draws its countdown and holds Continue until it ends (P-1012)', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00.000Z') });
    send.mockRejectedValueOnce(
      refused('cooldown', { status: 409, until: '2026-12-25T12:00:20.000Z' }),
    );
    await render(<EmailScreen />);
    await type('ada@example.com');
    await press();
    await waitFor(() =>
      expect(screen.getByTestId('signUpEmail.wait.timer')).toHaveTextContent('0:20'),
    );
    expect(screen.getByTestId('signUpEmail.continue')).toBeDisabled();
    await act(async () => {
      jest.advanceTimersByTime(20_000);
    });
    expect(screen.getByTestId('signUpEmail.continue')).toBeEnabled();
    jest.useRealTimers();
  });

  it('keeps the address when the member comes back from E2', async () => {
    useSignUpStore.getState().setSent({
      email: 'ada@example.com',
      resendAt: '2026-12-11T10:01:00.000Z',
      expiresAt: '2026-12-11T10:10:00.000Z',
      minutes: 10,
    });
    await render(<EmailScreen />);
    expect(screen.getByLabelText('Email').props.value).toBe('ada@example.com');
  });
});

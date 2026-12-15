import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { saveStep } from '@/lib/sign-up/calls';
import { PasswordScreen } from './password-screen';
import { refused, validation } from './test-errors';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }));
jest.mock('@/lib/sign-up/calls', () => ({
  ...jest.requireActual<object>('@/lib/sign-up/calls'),
  saveStep: jest.fn(() => Promise.resolve(5)),
}));
const save = jest.mocked(saveStep);

const typePassword = async (value: string) =>
  fireEvent.changeText(screen.getByTestId('signUpPassword.input'), value);
const typeConfirm = async (value: string) =>
  fireEvent.changeText(screen.getByTestId('signUpPassword.confirm'), value);
const press = async () => fireEvent.press(screen.getByTestId('signUpPassword.continue'));

describe('E5 · Create a password', () => {
  it('shows the board’s words, the rules it can show and step 4', async () => {
    await render(<PasswordScreen />);

    expect(screen.getByRole('header')).toHaveTextContent('Create a password');
    expect(
      screen.getByText('Make it one you don’t use anywhere else. Password managers are welcome.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('4/10')).toBeOnTheScreen();
    expect(screen.getByLabelText('Password').props.autoComplete).toBe('new-password');
    expect(screen.getByLabelText('Confirm password').props.textContentType).toBe('newPassword');
    // No composition hint: rule 5 and STD-21 set no composition rules (GAP-MOD03-96).
    expect(screen.queryByText('Letters and numbers')).toBeNull();
    expect(screen.getByLabelText('Not a common or leaked password')).toBeOnTheScreen();
    // The minimum length is not known until the app reads config (MOD-02-MOB-01).
    expect(screen.queryByTestId('signUpPassword.ruleLength')).toBeNull();
    expect(
      screen.getByText('Your progress is saved from here. You can finish the rest anytime.'),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Create account' })).toBeOnTheScreen();
    expect(screen.queryByTestId('signUpPassword.strength')).toBeNull();
  });

  it('strong: the meter follows what is typed', async () => {
    await render(<PasswordScreen />);
    await typePassword('abcdefgh');
    expect(screen.getByText('TOO WEAK')).toBeOnTheScreen();

    await typePassword('abcdefg1');
    expect(screen.getByText('WEAK')).toBeOnTheScreen();
    await typePassword('Abcdefg1');
    expect(screen.getByText('GOOD')).toBeOnTheScreen();
    await typePassword('Abcdef1!');
    expect(screen.getByText('STRONG')).toBeOnTheScreen();
  });

  it('one Show / Hide shows both fields', async () => {
    await render(<PasswordScreen />);
    const control = screen.getByRole('button', { name: 'Show passwords' });
    expect(control).toHaveTextContent('Show');
    await fireEvent.press(control);

    expect(screen.getByLabelText('Password').props.secureTextEntry).toBe(false);
    expect(screen.getByLabelText('Confirm password').props.secureTextEntry).toBe(false);
    expect(screen.getByRole('button', { name: 'Hide passwords' })).toHaveTextContent('Hide');
  });

  it('mismatch: says so inline as soon as the confirmation differs', async () => {
    await render(<PasswordScreen />);
    await typePassword('Abcdef1!');
    await typeConfirm('Abcdef1');

    expect(screen.getByRole('alert')).toHaveTextContent('The two passwords don’t match yet.');
    await press();
    expect(save).not.toHaveBeenCalled();
    await typeConfirm('Abcdef1!');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('mismatch: an empty confirmation is shown on Create account', async () => {
    await render(<PasswordScreen />);
    await typePassword('Abcdef1!');
    expect(screen.queryByRole('alert')).toBeNull();
    await press();
    expect(screen.getByRole('alert')).toHaveTextContent('The two passwords don’t match yet.');
    expect(save).not.toHaveBeenCalled();
  });

  it('asks for a password before anything else', async () => {
    await render(<PasswordScreen />);
    await press();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter Password.');
    await typePassword('a');
    expect(screen.queryByText('Enter Password.')).toBeNull();
  });

  it('saves the password step and goes to the step the API answers', async () => {
    await render(<PasswordScreen />);
    await typePassword('Abcdef1!');
    await typeConfirm('Abcdef1!');
    await fireEvent(screen.getByTestId('signUpPassword.confirm'), 'submitEditing');

    expect(save).toHaveBeenCalledWith({ step: 'password', password: 'Abcdef1!' });
    // Step 5 is C1, MOD-03-MOB-05's: the entry route's fallback until it lands.
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/specs'));
  });

  it.each([
    ['breached', 'This password has appeared in a data breach. Choose a different one.'],
    ['too_short', 'Some details need fixing. Check the highlighted fields and try again.'],
  ])('shows a password refused as %s under the field', async (code, words) => {
    save.mockRejectedValueOnce(validation('password', code));
    await render(<PasswordScreen />);
    await typePassword('password1');
    await typeConfirm('password1');
    await press();
    await waitFor(() =>
      expect(screen.getByTestId('signUpPassword.input.error')).toHaveTextContent(words),
    );
  });

  it('shows any other refusal in the error module’s words', async () => {
    save.mockRejectedValueOnce(refused('no_connection', { status: null, retry: 'backoff' }));
    await render(<PasswordScreen />);
    await typePassword('Abcdef1!');
    await typeConfirm('Abcdef1!');
    await press();
    await waitFor(() =>
      expect(screen.getByTestId('signUpPassword.error')).toHaveTextContent(
        "You're offline. Check your connection and try again.",
      ),
    );
    expect(screen.getByTestId('signUpPassword.error').props.accessibilityRole).toBe('alert');
    expect(screen.getByTestId('signUpPassword.error').props.accessibilityLiveRegion).toBe(
      'assertive',
    );
  });
});

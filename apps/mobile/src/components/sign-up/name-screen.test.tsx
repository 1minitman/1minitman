import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import { saveStep } from '@/lib/sign-up/calls';
import { NameScreen } from './name-screen';
import { refused, validation } from './test-errors';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => false),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }));
jest.mock('@/lib/sign-up/calls', () => ({
  ...jest.requireActual<object>('@/lib/sign-up/calls'),
  saveStep: jest.fn(() => Promise.resolve(4)),
}));
const save = jest.mocked(saveStep);

const press = async () => fireEvent.press(screen.getByTestId('signUpName.continue'));

describe('E3 · Your name', () => {
  it('ready: shows the board’s words, the hint with the name typed, and step 3', async () => {
    await render(<NameScreen />);

    expect(screen.getByRole('header')).toHaveTextContent('What’s your name?');
    expect(
      screen.getByText('Use your real name. It’s kept private and helps keep 1minitman safe.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('3/10')).toBeOnTheScreen();
    expect(screen.getByLabelText('First name').props.autoComplete).toBe('given-name');
    expect(screen.getByLabelText('Last name').props.autoComplete).toBe('family-name');
    expect(
      screen.getByText('People see you as your first name. Change it anytime in Profile.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('Never shown on your profile or in chats.')).toBeOnTheScreen();

    await fireEvent.changeText(screen.getByTestId('signUpName.first'), ' Ada ');
    expect(
      screen.getByText('People see you as Ada. Change it anytime in Profile.'),
    ).toBeOnTheScreen();
  });

  it('saves the name step and goes to the step the API answers (E5)', async () => {
    await render(<NameScreen />);
    await fireEvent.changeText(screen.getByTestId('signUpName.first'), ' Ada ');
    await fireEvent.changeText(screen.getByTestId('signUpName.last'), 'Obi');
    await press();

    expect(save).toHaveBeenCalledWith({ step: 'name', first_name: 'Ada', last_name: 'Obi' });
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/password'));
  });

  it('sends no last name when none is given, also from the return key', async () => {
    await render(<NameScreen />);
    await fireEvent.changeText(screen.getByTestId('signUpName.first'), 'Ada');
    await fireEvent(screen.getByTestId('signUpName.last'), 'submitEditing');
    expect(save).toHaveBeenCalledWith({ step: 'name', first_name: 'Ada', last_name: null });
  });

  it('asks for a first name before sending', async () => {
    await render(<NameScreen />);
    await press();
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter First name.');
    await fireEvent.changeText(screen.getByTestId('signUpName.first'), 'A');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['reserved', 'That name is reserved. Please use your real first name.'],
    ['not_allowed', 'That name is reserved. Please use your real first name.'],
    ['contact_details', 'Use letters, spaces, hyphens or apostrophes only.'],
    ['invalid_format', 'Use letters, spaces, hyphens or apostrophes only.'],
  ])('blocked name: a first name refused as %s gets the board’s message', async (code, words) => {
    save.mockRejectedValueOnce(validation('first_name', code));
    await render(<NameScreen />);
    await fireEvent.changeText(screen.getByTestId('signUpName.first'), 'Admin');
    await press();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(words));
    expect(screen.getByRole('alert').props.testID).toBe('signUpName.first.error');
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('shows any other refusal in the error module’s words', async () => {
    save.mockRejectedValueOnce(refused('illegal_state', { status: 409 }));
    await render(<NameScreen />);
    await fireEvent.changeText(screen.getByTestId('signUpName.first'), 'Ada');
    await press();
    await waitFor(() =>
      expect(screen.getByTestId('signUpName.error')).toHaveTextContent(
        'That has already changed. Refresh to see where it stands now.',
      ),
    );
  });

  it('draws no Back when the member resumed here', async () => {
    await render(<NameScreen />);
    expect(screen.queryByTestId('nav.back')).toBeNull();
  });

  it('on iOS, a form-level refusal is announced', async () => {
    const os = Platform.OS;
    Platform.OS = 'ios';
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    save.mockRejectedValueOnce(refused('illegal_state', { status: 409 }));
    await render(<NameScreen />);
    await fireEvent.changeText(screen.getByTestId('signUpName.first'), 'Ada');
    await press();
    await waitFor(() =>
      expect(announce).toHaveBeenCalledWith(
        'That has already changed. Refresh to see where it stands now.',
      ),
    );
    expect(screen.getByTestId('signUpName.error').props.accessibilityLiveRegion).toBe('assertive');
    announce.mockRestore();
    Platform.OS = os;
  });
});

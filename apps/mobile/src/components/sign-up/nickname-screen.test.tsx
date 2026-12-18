import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { saveNickname } from '@/lib/sign-up/calls';
import { useSessionStore } from '@/stores/session';
import { NicknameScreen } from './nickname-screen';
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
  saveNickname: jest.fn(() => Promise.resolve()),
}));
const save = jest.mocked(saveNickname);

const member = (step: number) => ({
  id: '0190a000-0000-7000-8000-000000000352',
  status: 'onboarding' as const,
  onboarding_step: step,
  onboarding_completed_at: null,
  locale: 'en' as const,
});

afterEach(() => useSessionStore.getState().clear());

const type = async (value: string) =>
  fireEvent.changeText(screen.getByTestId('signUpNickname.input'), value);
const press = async () => fireEvent.press(screen.getByTestId('signUpNickname.continue'));

describe('E4 · Your nickname', () => {
  it('ready: shows the board’s words and counts characters to 20', async () => {
    await render(<NicknameScreen />);

    expect(screen.getByRole('header')).toHaveTextContent('Choose a nickname');
    expect(
      screen.getByText('This is the only name people will see. It doesn’t have to be unique.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('4/10')).toBeOnTheScreen();
    expect(screen.getByTestId('signUpNickname.counter')).toHaveTextContent('0/20');
    await type('Ada  😀 ');
    expect(screen.getByTestId('signUpNickname.counter')).toHaveTextContent('5/20');
    // The card preview's sample age and city are not facts about this member: no preview.
    expect(screen.queryByText('HOW YOUR CARD WILL LOOK')).toBeNull();
  });

  it('marks the counter past 20 and says so on Continue, without sending', async () => {
    await render(<NicknameScreen />);
    await type('A'.repeat(21));
    const counter = screen.getByTestId('signUpNickname.counter');
    expect(counter).toHaveTextContent('21/20');
    expect(counter.props.accessibilityLiveRegion).toBe('polite');
    await press();
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Nickname can have at most 20 characters.');
  });

  it('contact details: a phone number is pointed out as it is typed', async () => {
    await render(<NicknameScreen />);
    await type('Ada 0803 123 4567');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Phone numbers can’t go in your nickname. Share contact details only after you match.',
    );
    await type('Ada');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('contact details: an e-mail, link or handle is pointed out as it is typed', async () => {
    await render(<NicknameScreen />);
    await type('@ada');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Emails, links and @handles can’t go in your nickname.',
    );
  });

  it('asks for two characters before sending', async () => {
    await render(<NicknameScreen />);
    await type(' A ');
    await press();
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Use at least 2 characters.');
  });

  it('saves the nickname and goes to the member’s saved step', async () => {
    useSessionStore.getState().setMember(member(4));
    await render(<NicknameScreen />);
    await type(' Ada ');
    await fireEvent(screen.getByTestId('signUpNickname.input'), 'submitEditing');

    expect(save).toHaveBeenCalledWith('Ada');
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/password'));
  });

  it('goes to the fallback when the saved step has no screen yet', async () => {
    // Every step from 3 has its screen now; step 2 (E2) never comes back from the API.
    useSessionStore.getState().setMember(member(2));
    await render(<NicknameScreen />);
    await type('Ada');
    await press();
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/specs'));
  });

  it.each([
    ['contact_details', 'Ada', 'Emails, links and @handles can’t go in your nickname.'],
    ['reserved', 'Admin', "That Nickname isn't available. Try another."],
    ['too_short', 'Ad', 'Use at least 2 characters.'],
    ['too_long', 'Ada', 'Nickname can have at most 20 characters.'],
  ])('maps a nickname the API refused as %s', async (code, value, words) => {
    save.mockRejectedValueOnce(validation('nickname', code));
    await render(<NicknameScreen />);
    await type(value);
    await press();
    await waitFor(() =>
      expect(screen.getByTestId('signUpNickname.input.error')).toHaveTextContent(words),
    );
  });

  it('shows any other refusal in the error module’s words', async () => {
    save.mockRejectedValueOnce(refused('nickname_unavailable', { status: 409 }));
    await render(<NicknameScreen />);
    await type('Ada');
    await press();
    await waitFor(() =>
      expect(screen.getByTestId('signUpNickname.error')).toHaveTextContent(
        'Someone else is using that nickname. Try another.',
      ),
    );
    expect(screen.getByTestId('signUpNickname.error').props.accessibilityRole).toBe('alert');
    expect(screen.getByTestId('signUpNickname.error').props.accessibilityLiveRegion).toBe(
      'assertive',
    );
  });
});

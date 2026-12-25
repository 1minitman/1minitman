import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { realSetUpRoute } from '@/lib/sign-up/calls';
import { saveSetUpStep } from '@/lib/sign-up/setup-calls';
import { useSetUpStore } from '@/stores/set-up';
import { refused } from '@/components/sign-up/test-errors';
import { GenderScreen, IntentionScreen, InterestScreen } from './about-you-screens';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }));
jest.mock('@/lib/sign-up/setup-calls', () => ({
  ...jest.requireActual<object>('@/lib/sign-up/setup-calls'),
  saveSetUpStep: jest.fn(),
}));
const save = jest.mocked(saveSetUpStep);
jest.mock('@/lib/sign-up/calls', () => ({
  ...jest.requireActual<object>('@/lib/sign-up/calls'),
  realSetUpRoute: jest.fn(),
}));
const real = jest.mocked(realSetUpRoute);

afterEach(() => {
  jest.clearAllMocks();
  useSetUpStore.getState().clear();
});

describe('C2 · I am', () => {
  it('shows the board’s words and step 6; Continue waits for a choice', async () => {
    await render(<GenderScreen />);
    expect(screen.getByRole('header')).toHaveTextContent('I am a…');
    expect(
      screen.getByText('This shows on your profile and helps us find the right people for you.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('ABOUT YOU')).toBeOnTheScreen();
    expect(screen.getByText('6/10')).toBeOnTheScreen();
    expect(screen.getByRole('radio', { name: 'Man' })).toBeOnTheScreen();
    expect(screen.getByTestId('gender.continue').props.accessibilityState).toEqual({
      disabled: true,
    });
  });

  it('saves the choice and goes to the step the API answers (C3)', async () => {
    save.mockResolvedValue(7);
    await render(<GenderScreen />);
    await fireEvent.press(screen.getByTestId('gender.woman'));
    expect(screen.getByRole('radio', { name: 'Woman' }).props.accessibilityState).toEqual({
      checked: true,
    });
    await fireEvent.press(screen.getByTestId('gender.continue'));
    expect(save).toHaveBeenCalledWith({ step: 'gender', gender: 'woman' });
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/interested-in'));
  });

  it('keeps the choice when the member comes back', async () => {
    useSetUpStore.getState().setGender('man');
    await render(<GenderScreen />);
    expect(screen.getByRole('radio', { name: 'Man' }).props.accessibilityState).toEqual({
      checked: true,
    });
  });

  it('a refusal shows the error module’s message and stays', async () => {
    save.mockRejectedValue(refused('dependency_unavailable', { status: 503 }));
    await render(<GenderScreen />);
    await fireEvent.press(screen.getByTestId('gender.man'));
    await fireEvent.press(screen.getByTestId('gender.continue'));
    expect(await screen.findByTestId('gender.error')).toBeOnTheScreen();
    expect(mockRouter.push).not.toHaveBeenCalled();
    // Choosing again clears it.
    await fireEvent.press(screen.getByTestId('gender.woman'));
    expect(screen.queryByTestId('gender.error')).toBeNull();
  });

  it('409 illegal_state: set-up is read again and the real step opens (P-1011, M2)', async () => {
    save.mockRejectedValue(refused('illegal_state', { status: 409 }));
    real.mockResolvedValue('/rules');
    await render(<GenderScreen />);
    await fireEvent.press(screen.getByTestId('gender.man'));
    await fireEvent.press(screen.getByTestId('gender.continue'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/rules'));
    expect(screen.queryByTestId('gender.error')).toBeNull();
  });

  it('409 illegal_state and the read fails: the error stays on the screen', async () => {
    save.mockRejectedValue(refused('illegal_state', { status: 409 }));
    real.mockRejectedValue(refused('dependency_unavailable', { status: 503 }));
    await render(<GenderScreen />);
    await fireEvent.press(screen.getByTestId('gender.man'));
    await fireEvent.press(screen.getByTestId('gender.continue'));
    expect(await screen.findByTestId('gender.error')).toBeOnTheScreen();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });
});

describe('C3 · Interested in', () => {
  it('offers men, women and both, at step 7, and saves interested_in', async () => {
    save.mockResolvedValue(8);
    await render(<InterestScreen />);
    expect(screen.getByRole('header')).toHaveTextContent('Who would you like to meet?');
    expect(screen.getByText('7/10')).toBeOnTheScreen();
    expect(screen.getAllByRole('radio').map((radio) => radio.props.accessibilityLabel)).toEqual([
      'Men',
      'Women',
      'Both',
    ]);
    await fireEvent.press(screen.getByTestId('interestedIn.both'));
    await fireEvent.press(screen.getByTestId('interestedIn.continue'));
    expect(save).toHaveBeenCalledWith({ step: 'interested_in', interested_in: 'both' });
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/intention'));
  });
});

describe('C4 · What are you here for?', () => {
  it('offers the five intentions with their hints, at step 8, and saves one', async () => {
    save.mockResolvedValue(9);
    await render(<IntentionScreen />);
    expect(screen.getByText('8/10')).toBeOnTheScreen();
    expect(screen.getAllByRole('radio').map((radio) => radio.props.accessibilityLabel)).toEqual([
      'Long-term, Looking for a partner',
      'Long-term, open to short, Serious, but no rush',
      'Short-term fun, Something casual for now',
      'New friends, Meet people, see what happens',
      'Still figuring it out, Open to where it goes',
    ]);
    await fireEvent.press(screen.getByTestId('intention.long_open_short'));
    await fireEvent.press(screen.getByTestId('intention.continue'));
    expect(save).toHaveBeenCalledWith({ step: 'intention', intention: 'long_open_short' });
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/rules'));
  });
});

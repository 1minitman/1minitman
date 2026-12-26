import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/** No garbage-collection timer: nothing keeps Jest running after the tests. */
const testQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { clearLocalData } from '@/lib/sign-out';
import { saveSetUpStep } from '@/lib/sign-up/setup-calls';
import { realSetUpRoute } from '@/lib/sign-up/calls';
import { useSetUpStore } from '@/stores/set-up';
import { refused } from '@/components/sign-up/test-errors';
import { AgeBlockedScreen } from './age-blocked-screen';
import { BirthdayScreen } from './birthday-screen';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }));
jest.mock('@/lib/sign-out', () => ({ clearLocalData: jest.fn(() => Promise.resolve()) }));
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
const clear = jest.mocked(clearLocalData);

const today = () => new Date('2026-12-12T10:00:00Z');
const withQuery = (node: ReactNode) => (
  <QueryClientProvider client={testQueryClient()}>{node}</QueryClientProvider>
);
const type = async (day: string, month: string, year: string) => {
  await fireEvent.changeText(screen.getByTestId('birthday.day'), day);
  await fireEvent.changeText(screen.getByTestId('birthday.month'), month);
  await fireEvent.changeText(screen.getByTestId('birthday.year'), year);
};

afterEach(() => {
  jest.clearAllMocks();
  useSetUpStore.getState().clear();
});

describe('C1 · Your birthday', () => {
  it('shows the board’s words at step 5; Continue waits for a whole date', async () => {
    await render(withQuery(<BirthdayScreen now={today} />));
    expect(screen.getByRole('header')).toHaveTextContent('When’s your birthday?');
    expect(screen.getByText('Your age will show. Your birthday won’t.')).toBeOnTheScreen();
    expect(screen.getByText('5/10')).toBeOnTheScreen();
    expect(screen.getByTestId('birthday.preview')).toHaveTextContent(
      'Enter your full date of birth.',
    );
    expect(
      screen.getByText(
        '1minitman is for adults 18 and over. Your age is checked again when you verify for your Black Badge.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('birthday.continue').props.accessibilityState).toEqual({
      disabled: true,
    });
  });

  it('keeps digits only and says the age the member will appear as', async () => {
    await render(withQuery(<BirthdayScreen now={today} />));
    await type('1a4', '03', '19 99');
    expect(useSetUpStore.getState().birth).toEqual({ day: '14', month: '03', year: '1999' });
    expect(screen.getByTestId('birthday.preview')).toHaveTextContent('You’ll appear as 27.');
  });

  it('asks to confirm, then saves the date and goes to the step the API answers', async () => {
    save.mockResolvedValue(6);
    await render(withQuery(<BirthdayScreen now={today} />));
    await type('14', '03', '1999');
    await fireEvent.press(screen.getByTestId('birthday.continue'));
    expect(screen.getByText('You’re 27. Is that right?')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Born 14 March 1999. Your age shows on your profile and can’t be changed later without contacting support.',
      ),
    ).toBeOnTheScreen();
    expect(save).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('birthday.confirm'));
    expect(save).toHaveBeenCalledWith({ step: 'birth_date', birth_date: '1999-03-14' });
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/gender'));
  });

  it('"Change date" closes the sheet and keeps the fields', async () => {
    await render(withQuery(<BirthdayScreen now={today} />));
    await type('14', '03', '1999');
    await fireEvent.press(screen.getByTestId('birthday.continue'));
    await fireEvent.press(screen.getByTestId('birthday.change'));
    expect(screen.queryByTestId('birthday.confirmSheet')).toBeNull();
    expect(screen.getByTestId('birthday.day').props.value).toBe('14');
    // P-1075: the format is visible helper text, not only a placeholder.
    expect(screen.getByTestId('birthday.day.hint')).toHaveTextContent('DD');
    expect(screen.getByTestId('birthday.year.hint')).toHaveTextContent('YYYY');
    expect(save).not.toHaveBeenCalled();
  });

  it('under 18: the API turns the member away; the device is cleared and C1·X shows', async () => {
    save.mockRejectedValue(refused('age_gate_blocked', { status: 403 }));
    await render(withQuery(<BirthdayScreen now={today} />));
    await type('13', '12', '2008');
    expect(screen.getByTestId('birthday.preview')).toHaveTextContent('You’ll appear as 17.');
    await fireEvent.press(screen.getByTestId('birthday.continue'));
    await fireEvent.press(screen.getByTestId('birthday.confirm'));
    // The API decides: the date is sent even under 18, so the account is deleted there.
    expect(save).toHaveBeenCalledWith({ step: 'birth_date', birth_date: '2008-12-13' });
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/age-blocked'));
    expect(clear).toHaveBeenCalled();
    expect(useSetUpStore.getState().birth).toEqual({ day: '', month: '', year: '' });
  });

  it('another 403 is not the age gate: no clean-up, no C1·X, the error module’s message', async () => {
    save.mockRejectedValue(refused('forbidden', { status: 403 }));
    await render(withQuery(<BirthdayScreen now={today} />));
    await type('14', '03', '1999');
    await fireEvent.press(screen.getByTestId('birthday.continue'));
    await fireEvent.press(screen.getByTestId('birthday.confirm'));
    expect(await screen.findByTestId('birthday.error')).toBeOnTheScreen();
    expect(clear).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(useSetUpStore.getState().birth).toEqual({ day: '14', month: '03', year: '1999' });
  });

  it('another refusal shows the error module’s message and keeps the date', async () => {
    save.mockRejectedValue(refused('dependency_unavailable', { status: 503 }));
    await render(withQuery(<BirthdayScreen now={today} />));
    await type('14', '03', '1999');
    await fireEvent.press(screen.getByTestId('birthday.continue'));
    await fireEvent.press(screen.getByTestId('birthday.confirm'));
    expect(await screen.findByTestId('birthday.error')).toBeOnTheScreen();
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId('birthday.day'), '15');
    expect(screen.queryByTestId('birthday.error')).toBeNull();
  });

  it('409 illegal_state: set-up is read again and the real step opens (P-1011, M2)', async () => {
    save.mockRejectedValue(refused('illegal_state', { status: 409 }));
    real.mockResolvedValue('/gender');
    await render(withQuery(<BirthdayScreen now={today} />));
    await type('14', '03', '1999');
    await fireEvent.press(screen.getByTestId('birthday.continue'));
    await fireEvent.press(screen.getByTestId('birthday.confirm'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/gender'));
    expect(screen.queryByTestId('birthday.error')).toBeNull();
  });
});

describe('C1·X · Under 18', () => {
  it('shows the board’s words; Close goes to the entry route; no support link yet', async () => {
    await render(<AgeBlockedScreen />);
    expect(screen.getByRole('header')).toHaveTextContent('1minitman is for adults only');
    expect(
      screen.getByText(
        'You need to be 18 or older to join. We haven’t created an account, and we’ve deleted the details you entered.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('Entered the wrong date?')).toBeOnTheScreen();
    // H1 is not built: the words stay, the link does not (GAP-MOD03-91).
    expect(screen.queryByTestId('ageBlocked.support')).toBeNull();
    await fireEvent.press(screen.getByTestId('ageBlocked.close'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/** No garbage-collection timer: nothing keeps Jest running after the tests. */
const testQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { loadRuleDocuments, recordRuleConsents } from '@/lib/sign-up/setup-calls';
import { refused } from '@/components/sign-up/test-errors';
import { RulesScreen } from './rules-screen';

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
  loadRuleDocuments: jest.fn(),
  recordRuleConsents: jest.fn(),
}));
const load = jest.mocked(loadRuleDocuments);
const record = jest.mocked(recordRuleConsents);

const documents = {
  terms: { id: 'd-terms', version: '1.0' },
  privacy: { id: 'd-privacy', version: '2.1' },
  guidelines: { id: 'd-guidelines', version: '1.3' },
};
const Rules = () => (
  <QueryClientProvider client={testQueryClient()}>
    <RulesScreen />
  </QueryClientProvider>
);
const continueState = () => screen.getByTestId('rules.continue').props.accessibilityState;

beforeEach(() => load.mockResolvedValue(documents));
afterEach(() => jest.clearAllMocks());

describe('C5 · A few ground rules', () => {
  it('shows the board’s three rules under FINISH at step 9, with the documents read in the locale', async () => {
    await render(<Rules />);
    expect(screen.getByRole('header')).toHaveTextContent('A few ground rules');
    expect(screen.getByText('FINISH')).toBeOnTheScreen();
    expect(screen.getByText('9/10')).toBeOnTheScreen();
    expect(
      screen
        .getAllByRole('checkbox')
        .map((box) => [box.props.accessibilityLabel, box.props.accessibilityHint]),
    ).toEqual([
      ['I’m 18 or older', 'Adults only, always.'],
      [
        'I agree to the Terms of Service and Privacy Policy',
        'How we run the service and look after your data.',
      ],
      ['I’ll follow the Community Guidelines', 'Be real, be respectful, no money requests.'],
    ]);
    expect(load).toHaveBeenCalledWith('en');
  });

  it('P-1111 (Apple 5.1.1(i)): each document named is a link that opens it in the app', async () => {
    await render(<Rules />);
    const links = {
      terms: 'Terms of Service',
      privacy: 'Privacy Policy',
      guidelines: 'Community Guidelines',
    } as const;
    for (const [kind, name] of Object.entries(links)) {
      const link = screen.getByTestId(`rules.link.${kind}`);
      expect(link.props.accessibilityRole).toBe('link');
      expect(link).toHaveTextContent(name);
      await fireEvent.press(link);
      expect(mockRouter.push).toHaveBeenLastCalledWith(`/legal/${kind}`);
    }
    expect(screen.getAllByRole('link')).toHaveLength(3);
    // Opening a document does not tick its row.
    expect(continueState()).toEqual({ disabled: true });
    expect(screen.getByTestId('rules.terms').props.accessibilityState).toEqual({ checked: false });
  });

  it('P-1111: a screen reader opens the documents from the row’s actions', async () => {
    await render(<Rules />);
    const terms = screen.getByTestId('rules.terms');
    expect(terms.props.accessibilityActions).toEqual([
      { name: 'terms', label: 'Terms of Service' },
      { name: 'privacy', label: 'Privacy Policy' },
    ]);
    expect(screen.getByTestId('rules.guidelines').props.accessibilityActions).toEqual([
      { name: 'guidelines', label: 'Community Guidelines' },
    ]);
    expect(screen.getByTestId('rules.adult').props.accessibilityActions).toBeUndefined();
    await fireEvent(terms, 'accessibilityAction', { nativeEvent: { actionName: 'privacy' } });
    expect(mockRouter.push).toHaveBeenLastCalledWith('/legal/privacy');
    await fireEvent(screen.getByTestId('rules.guidelines'), 'accessibilityAction', {
      nativeEvent: { actionName: 'guidelines' },
    });
    expect(mockRouter.push).toHaveBeenLastCalledWith('/legal/guidelines');
    // An action the row does not offer (activate) does nothing here.
    await fireEvent(terms, 'accessibilityAction', { nativeEvent: { actionName: 'activate' } });
    expect(mockRouter.push).toHaveBeenCalledTimes(2);
  });

  it('stays off until all three are ticked, counting what is left', async () => {
    await render(<Rules />);
    expect(continueState()).toEqual({ disabled: true });
    expect(screen.getByTestId('rules.hint')).toHaveTextContent('Tick all three to continue');
    await fireEvent.press(screen.getByTestId('rules.adult'));
    expect(screen.getByTestId('rules.hint')).toHaveTextContent('Tick 2 more to continue');
    await fireEvent.press(screen.getByTestId('rules.terms'));
    await fireEvent.press(screen.getByTestId('rules.guidelines'));
    expect(screen.queryByTestId('rules.hint')).toBeNull();
    await waitFor(() => expect(continueState()).toEqual({ disabled: false }));
    // Unticking one turns it off again.
    await fireEvent.press(screen.getByTestId('rules.terms'));
    expect(
      screen.getByRole('checkbox', { name: /Terms of Service/ }).props.accessibilityState,
    ).toEqual({
      checked: false,
    });
    expect(continueState()).toEqual({ disabled: true });
  });

  it('records the four consents and goes to the step the API is at', async () => {
    record.mockResolvedValue(10);
    await render(<Rules />);
    for (const rule of ['adult', 'terms', 'guidelines']) {
      await fireEvent.press(screen.getByTestId(`rules.${rule}`));
    }
    await waitFor(() => expect(continueState()).toEqual({ disabled: false }));
    await fireEvent.press(screen.getByTestId('rules.continue'));
    expect(record).toHaveBeenCalledWith(documents);
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalled());
  });

  it('a failed document read offers Retry and keeps Continue off', async () => {
    load.mockRejectedValueOnce(refused('dependency_unavailable', { status: 503 }));
    await render(<Rules />);
    expect(await screen.findByTestId('rules.loadError')).toBeOnTheScreen();
    for (const rule of ['adult', 'terms', 'guidelines']) {
      await fireEvent.press(screen.getByTestId(`rules.${rule}`));
    }
    expect(continueState()).toEqual({ disabled: true });
    await fireEvent.press(screen.getByTestId('rules.retry'));
    await waitFor(() => expect(screen.queryByTestId('rules.loadError')).toBeNull());
    await waitFor(() => expect(continueState()).toEqual({ disabled: false }));
  });

  it('a refused consent shows the error module’s message and stays', async () => {
    record.mockRejectedValue(refused('dependency_unavailable', { status: 503 }));
    await render(<Rules />);
    for (const rule of ['adult', 'terms', 'guidelines']) {
      await fireEvent.press(screen.getByTestId(`rules.${rule}`));
    }
    await waitFor(() => expect(continueState()).toEqual({ disabled: false }));
    await fireEvent.press(screen.getByTestId('rules.continue'));
    expect(await screen.findByTestId('rules.error')).toBeOnTheScreen();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('version_not_current: the documents are read again, the ticks cleared, and the new versions sent (P-1011, M3)', async () => {
    const updated = { ...documents, terms: { id: 'd-terms-2', version: '1.1' } };
    load.mockResolvedValueOnce(documents).mockResolvedValue(updated);
    record.mockRejectedValueOnce(refused('version_not_current')).mockResolvedValueOnce(10);
    await render(<Rules />);
    const tickAll = async () => {
      for (const rule of ['adult', 'terms', 'guidelines']) {
        await fireEvent.press(screen.getByTestId(`rules.${rule}`));
      }
    };
    await tickAll();
    await waitFor(() => expect(continueState()).toEqual({ disabled: false }));
    await fireEvent.press(screen.getByTestId('rules.continue'));
    expect(await screen.findByTestId('rules.error')).toHaveTextContent(
      'This document has been updated. Read the new version to carry on.',
    );
    // Read again, and agreed to afresh.
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(continueState()).toEqual({ disabled: true });
    await tickAll();
    await waitFor(() => expect(continueState()).toEqual({ disabled: false }));
    await fireEvent.press(screen.getByTestId('rules.continue'));
    expect(record).toHaveBeenLastCalledWith(updated);
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalled());
  });
});

import { fireEvent, render, screen } from '@testing-library/react-native';
import Language from '@/app/language';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { usePreferencesStore } from '@/stores/preferences';
import { LanguageChip } from './language-chip';

// OB2 and its chip (P-0733). The device region is synthetic ('CI').
const mockRouter = { push: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  Stack: { Screen: () => null },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('expo-localization', () => ({ getLocales: () => [{ regionCode: 'CI' }] }));

beforeEach(() => {
  jest.clearAllMocks();
  usePreferencesStore.getState().reset();
  useConfigStore.setState({
    config: CONFIG({
      locales: [
        { code: 'en', native_name: 'English' },
        { code: 'fr', native_name: 'Français' },
      ],
      countries: [
        {
          iso2: 'CI',
          name_key: 'country.ci',
          dial_code: '+225',
          default_locale: 'fr',
          emergency_number: null,
          emergency_number_verified: false,
          allows_international: false,
          is_launch_market: false,
          default_market_status: null,
        },
      ],
    }),
  });
});

test('each offered language in its own name, the current one checked, the suggested one marked', async () => {
  await render(<Language />);
  expect(screen.getByTestId('ob2.locale.en').props.accessibilityState).toEqual({ checked: true });
  expect(screen.getByTestId('ob2.locale.fr')).toHaveTextContent(/Français/);
  expect(screen.getByTestId('ob2.suggested')).toHaveTextContent('Suggested');
  expect(screen.getByTestId('ob2.locale.fr')).toHaveTextContent(/Suggested/);
});

test('a choice applies at once; Done closes the sheet', async () => {
  await render(<Language />);
  await fireEvent.press(screen.getByTestId('ob2.locale.fr'));
  expect(usePreferencesStore.getState().locale).toBe('fr');
  expect(screen.getByTestId('ob2.locale.fr').props.accessibilityState).toEqual({ checked: true });
  await fireEvent.press(screen.getByTestId('ob2.done'));
  expect(mockRouter.back).toHaveBeenCalled();
});

test('the chip shows the current code and opens OB2', async () => {
  usePreferencesStore.getState().setLocale('fr');
  await render(<LanguageChip />);
  expect(screen.getByTestId('language.chip')).toHaveTextContent('FR');
  await fireEvent.press(screen.getByTestId('language.chip'));
  expect(mockRouter.push).toHaveBeenCalledWith('/language');
});

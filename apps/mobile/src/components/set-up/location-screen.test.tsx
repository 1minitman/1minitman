import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { askForLocation, currentPoint } from '@/lib/permissions/location';
import { completeOnboarding, saveLocation, searchCities } from '@/lib/sign-up/setup-calls';
import { useSetUpStore } from '@/stores/set-up';
import { refused } from '@/components/sign-up/test-errors';
import { LocationScreen } from './location-screen';

/** No garbage-collection timer: nothing keeps Jest running after the tests. */
const testQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }));
jest.mock('@/lib/permissions/location', () => ({
  askForLocation: jest.fn(),
  currentPoint: jest.fn(),
}));
jest.mock('@/lib/sign-up/setup-calls', () => ({
  ...jest.requireActual<object>('@/lib/sign-up/setup-calls'),
  saveLocation: jest.fn(() => Promise.resolve({ city: 'Lagos' })),
  completeOnboarding: jest.fn(() => Promise.resolve()),
  searchCities: jest.fn(),
}));
const ask = jest.mocked(askForLocation);
const point = jest.mocked(currentPoint);
const save = jest.mocked(saveLocation);
const complete = jest.mocked(completeOnboarding);
const search = jest.mocked(searchCities);

const Screen = () => (
  <QueryClientProvider client={testQueryClient()}>
    <LocationScreen />
  </QueryClientProvider>
);
const lagos = { id: 1, name: 'Lagos', country: 'NG', admin_area: 'Lagos State' };
const lekki = { id: 2, name: 'Lekki', country: 'NG', admin_area: 'Lagos State' };

afterEach(() => jest.clearAllMocks());

describe('C6 · Location', () => {
  it('primer: the board’s words and picture at step 10, under FINISH', async () => {
    await render(<Screen />);
    expect(screen.getByRole('header')).toHaveTextContent('See people near you');
    expect(
      screen.getByText(
        'We use your location to show people nearby. Your exact location is never shown, only a rounded distance like “3 km”.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('FINISH')).toBeOnTheScreen();
    expect(screen.getByText('10/10')).toBeOnTheScreen();
    expect(
      screen.getByRole('image', {
        name: 'You, shown as a solid dot inside a rounded 1 km area, and another person shown as an open ring 3 km away',
      }),
    ).toBeOnTheScreen();
    expect(ask).not.toHaveBeenCalled();
  });

  it('allowed: sends the point and whether it is precise, completes, and opens My Specs', async () => {
    useSetUpStore.getState().setGender('woman');
    ask.mockResolvedValue({ state: 'granted', precise: false });
    point.mockResolvedValue({ latitude: 6.52, longitude: 3.38 });
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.allow'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/specs'));
    expect(save).toHaveBeenCalledWith({
      source: 'gps',
      latitude: 6.52,
      longitude: 3.38,
      precise_ok: false,
    });
    expect(complete).toHaveBeenCalled();
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(complete.mock.invocationCallOrder[0]!);
    expect(useSetUpStore.getState().gender).toBeNull();
  });

  it('denied: the city search; a picked city is saved and set-up completes', async () => {
    ask.mockResolvedValue({ state: 'denied', canAskAgain: true });
    search.mockResolvedValue([lagos, lekki]);
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.allow'));
    expect(await screen.findByText('Where are you based?')).toBeOnTheScreen();
    expect(point).not.toHaveBeenCalled();
    expect(screen.getByTestId('location.confirmCity').props.accessibilityState).toEqual({
      disabled: true,
    });
    await fireEvent.changeText(screen.getByTestId('location.citySearch'), 'La');
    expect(await screen.findByRole('radio', { name: 'Lekki, Lagos State, NG' })).toBeOnTheScreen();
    expect(search).toHaveBeenCalledWith('La');
    await fireEvent.press(screen.getByTestId('location.city.2'));
    expect(screen.getByRole('button', { name: 'Use Lekki' })).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('location.confirmCity'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/specs'));
    expect(save).toHaveBeenCalledWith({ source: 'city', city_id: 2 });
  });

  it('"Enter my city instead" and back; no city matches; a waitlist city is refused', async () => {
    search.mockResolvedValueOnce([]).mockResolvedValue([lagos]);
    save.mockRejectedValueOnce(refused('market_waitlist', { status: 403 }));
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.useCity'));
    await fireEvent.changeText(screen.getByTestId('location.citySearch'), 'Zz');
    expect(await screen.findByTestId('location.noCity')).toHaveTextContent('No city matches “Zz”.');
    await fireEvent.changeText(screen.getByTestId('location.citySearch'), 'Lag');
    await fireEvent.press(await screen.findByTestId('location.city.1'));
    await fireEvent.press(screen.getByTestId('location.confirmCity'));
    expect(await screen.findByTestId('location.error')).toBeOnTheScreen();
    expect(complete).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('location.usePrimer'));
    expect(screen.getByRole('header')).toHaveTextContent('See people near you');
  });

  it('a failed position or save on the GPS path shows the error and stays', async () => {
    ask.mockResolvedValue({ state: 'granted', precise: true });
    point.mockRejectedValue(refused('dependency_unavailable', { status: 503 }));
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.allow'));
    expect(await screen.findByTestId('location.error')).toBeOnTheScreen();
    expect(save).not.toHaveBeenCalled();
  });
});

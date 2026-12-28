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

  // P-1192 (TRX-966, store S16): no prompt can show, so OB3 says how to turn it on in Settings.
  it('denied for good (cannot ask again): OB3 opens over the city search', async () => {
    ask.mockResolvedValue({ state: 'denied', canAskAgain: false });
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.allow'));
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith('/permissions/location?cause=denied'),
    );
    expect(await screen.findByText('Where are you based?')).toBeOnTheScreen();
    expect(point).not.toHaveBeenCalled();
  });

  it('denied, but the system can ask again: the city search, no OB3', async () => {
    ask.mockResolvedValue({ state: 'denied', canAskAgain: true });
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.allow'));
    expect(await screen.findByText('Where are you based?')).toBeOnTheScreen();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('"Enter my city instead" and back; no city matches', async () => {
    search.mockResolvedValueOnce([]).mockResolvedValue([lagos]);
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.useCity'));
    await fireEvent.changeText(screen.getByTestId('location.citySearch'), 'Zz');
    expect(await screen.findByTestId('location.noCity')).toHaveTextContent('No city matches “Zz”.');
    await fireEvent.press(screen.getByTestId('location.usePrimer'));
    expect(screen.getByRole('header')).toHaveTextContent('See people near you');
  });

  // P-0946, the behaviour half of GAP-MOD03-09.
  const pickLagos = async () => {
    search.mockResolvedValue([lagos, lekki]);
    await fireEvent.press(screen.getByTestId('location.useCity'));
    await fireEvent.changeText(screen.getByTestId('location.citySearch'), 'La');
    await fireEvent.press(await screen.findByTestId('location.city.1'));
    await fireEvent.press(screen.getByTestId('location.confirmCity'));
  };

  it('a waitlist city says so, with no link yet, and another city can be picked', async () => {
    save.mockRejectedValueOnce(refused('market_waitlist', { status: 403 }));
    await render(<Screen />);
    await pickLagos();
    expect(await screen.findByTestId('location.waitlist')).toHaveTextContent(
      /We're not in your city yet.*Join the waitlist and we'll tell you when we open/,
    );
    expect(screen.queryByTestId('location.invite.send')).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('location.pickAnother'));
    expect(await screen.findByText('Where are you based?')).toBeOnTheScreen();
    await fireEvent.changeText(screen.getByTestId('location.citySearch'), 'Le');
    await fireEvent.press(await screen.findByTestId('location.city.2'));
    await fireEvent.press(screen.getByTestId('location.confirmCity'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/specs'));
    expect(save).toHaveBeenLastCalledWith({ source: 'city', city_id: 2 });
  });

  it('a beta city asks for the invite code and sends it with the same city', async () => {
    save.mockRejectedValueOnce(refused('invite_required', { status: 403 }));
    await render(<Screen />);
    await pickLagos();
    expect(await screen.findByTestId('location.invite')).toHaveTextContent(
      /Your city needs an invite.*need an invite code for now/,
    );
    expect(screen.getByTestId('location.invite.send')).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId('location.inviteCode'), ' ABC123 ');
    await fireEvent.press(screen.getByTestId('location.invite.send'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/specs'));
    expect(save).toHaveBeenLastCalledWith({ source: 'city', city_id: 1, invite_code: 'ABC123' });
  });

  it('a completion that fails after the place is saved is retried alone, never the redeemed code again (P-1011, M1)', async () => {
    save.mockRejectedValueOnce(refused('invite_required', { status: 403 }));
    complete.mockRejectedValueOnce(refused('dependency_unavailable', { status: 503 }));
    await render(<Screen />);
    await pickLagos();
    await fireEvent.changeText(await screen.findByTestId('location.inviteCode'), 'ABC123');
    await fireEvent.press(screen.getByTestId('location.invite.send'));
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(mockRouter.replace).not.toHaveBeenCalled();
    // The place and its code were saved once; trying again only completes.
    await fireEvent.press(screen.getByTestId('location.invite.send'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/specs'));
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ source: 'city', city_id: 1, invite_code: 'ABC123' });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('a wrong, used or expired code shows on the field and stays', async () => {
    save.mockRejectedValueOnce(refused('invite_required', { status: 403 })).mockRejectedValueOnce(
      refused('validation', {
        status: 422,
        fields: [{ path: 'invite_code', code: 'not_allowed', message: 'unknown code' }],
      }),
    );
    await render(<Screen />);
    await pickLagos();
    await fireEvent.changeText(await screen.findByTestId('location.inviteCode'), 'WRONG');
    await fireEvent.press(screen.getByTestId('location.invite.send'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('location.invite')).toBeOnTheScreen();
    expect(screen.getByTestId('location.inviteCode.error')).toBeOnTheScreen();
    expect(screen.queryByTestId('location.error')).toBeNull();
    expect(complete).not.toHaveBeenCalled();
  });

  it('a GPS point in a beta city is sent again with the code', async () => {
    ask.mockResolvedValue({ state: 'granted', precise: false });
    point.mockResolvedValue({ latitude: 6.5, longitude: 3.4 });
    save.mockRejectedValueOnce(refused('invite_required', { status: 403 }));
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.allow'));
    await fireEvent.changeText(await screen.findByTestId('location.inviteCode'), 'XYZ');
    await fireEvent.press(screen.getByTestId('location.invite.send'));
    await waitFor(() =>
      expect(save).toHaveBeenLastCalledWith({
        source: 'gps',
        latitude: 6.5,
        longitude: 3.4,
        precise_ok: false,
        invite_code: 'XYZ',
      }),
    );
  });

  it('from the GPS path, "Pick another city" opens the city search', async () => {
    ask.mockResolvedValue({ state: 'granted', precise: true });
    point.mockResolvedValue({ latitude: 6.5, longitude: 3.4 });
    save.mockRejectedValueOnce(refused('market_waitlist', { status: 403 }));
    await render(<Screen />);
    await fireEvent.press(screen.getByTestId('location.allow'));
    await fireEvent.press(await screen.findByTestId('location.pickAnother'));
    expect(await screen.findByText('Where are you based?')).toBeOnTheScreen();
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

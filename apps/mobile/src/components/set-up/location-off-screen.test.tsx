import { fireEvent, render, screen } from '@testing-library/react-native';
import { LocationOffScreen, locationOffCause, settingsSteps } from './location-off-screen';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));

afterEach(() => jest.clearAllMocks());

describe('OB3 · Location is off', () => {
  it('reads the cause from the route, denied by default', () => {
    expect(locationOffCause('off')).toBe('off');
    expect(locationOffCause('approximate')).toBe('approximate');
    expect(locationOffCause(undefined)).toBe('denied');
    expect(locationOffCause('anything')).toBe('denied');
  });

  it('denied at sign-up, on Android: the board’s words and steps', async () => {
    await render(<LocationOffScreen cause="denied" platform="android" />);
    expect(screen.getByText('LOCATION DENIED')).toBeOnTheScreen();
    expect(screen.getByRole('header')).toHaveTextContent('You said no to location');
    expect(
      screen.getByText(
        'That’s fine. You can turn it on in Settings, or tell us your city and we’ll show people there.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('TURN IT ON IN ANDROID SETTINGS')).toBeOnTheScreen();
    for (const step of [
      'Open Settings › Apps › 1minitman',
      'Tap Permissions › Location',
      'Choose Allow only while using the app',
    ]) {
      expect(screen.getByText(step)).toBeOnTheScreen();
    }
    expect(
      screen.getByText(
        'Others only ever see a rounded distance, like “3 km”. Never your exact spot.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Open app settings' })).toBeOnTheScreen();
    // P-1192: opened from C6, "Use my city instead" goes back to C6's city search.
    await fireEvent.press(screen.getByRole('button', { name: 'Use my city instead' }));
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('denied with nothing to go back to: "Use my city instead" opens C6 from the link map', async () => {
    mockRouter.canGoBack.mockReturnValueOnce(false);
    await render(<LocationOffScreen cause="denied" platform="android" />);
    await fireEvent.press(screen.getByRole('button', { name: 'Use my city instead' }));
    expect(mockRouter.push).toHaveBeenCalledWith('/location');
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('turned off later: "Use my city instead" opens C6, never back', async () => {
    await render(<LocationOffScreen cause="off" platform="android" />);
    await fireEvent.press(screen.getByRole('button', { name: 'Use my city instead' }));
    expect(mockRouter.push).toHaveBeenCalledWith('/location');
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('turned off later, on iOS: the owner’s words (P-1372); Back goes home', async () => {
    await render(<LocationOffScreen cause="off" platform="ios" />);
    expect(screen.getByText('LOCATION OFF')).toBeOnTheScreen();
    expect(screen.queryByText('SPECS PAUSED')).toBeNull();
    expect(
      screen.getByText(
        'We’ll keep showing people near the last place you shared. Turn location back on, or pick a city, to update it. Your matches and chats still work.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByRole('header')).toHaveTextContent('Location is turned off');
    expect(screen.getByText('TURN IT ON IN IOS SETTINGS')).toBeOnTheScreen();
    expect(screen.getByText('Choose While Using the App')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('nav.back'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/specs');
  });

  it('approximate: the precise-location step; Back returns where it came from', async () => {
    await render(<LocationOffScreen cause="approximate" platform="ios" />);
    expect(screen.getByText('APPROXIMATE LOCATION')).toBeOnTheScreen();
    expect(screen.getByRole('header')).toHaveTextContent('Distances may be off by a few km');
    expect(screen.getByText('Turn on Precise Location')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Keep approximate' })).toBeOnTheScreen();
    expect(settingsSteps(false, true)[2]).toBe('auth.setUp.locationOff.step.androidPrecise');
    await fireEvent.press(screen.getByTestId('nav.back'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('Open settings opens the app’s settings page; a failure changes nothing', async () => {
    const openSettings = jest.fn(() => Promise.reject(new Error('no settings')));
    await render(<LocationOffScreen cause="denied" platform="ios" openSettings={openSettings} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Open Settings' }));
    expect(openSettings).toHaveBeenCalled();
    expect(screen.getByRole('header')).toBeOnTheScreen();
  });
});

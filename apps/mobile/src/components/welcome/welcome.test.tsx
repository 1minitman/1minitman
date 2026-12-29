import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type * as ReactNative from 'react-native';
import { AccessibilityInfo } from 'react-native';
import Welcome, { welcomeStep } from '@/app/(onboarding)/welcome/[step]';
import SignUp from '@/app/(onboarding)/sign-up';
import { AUTH_LINKS, linkFor, type AuthLinks } from '@/lib/auth/links';
import { destinationFor, routeFor } from '@/lib/auth/guards';
import { welcomeLeadsIn } from '@/lib/auth/welcome-routes';
import { RING_START_SECONDS, timeLabel } from './countdown-ring';
import { SignUpStart, splitPlaces } from './sign-up-start';
import { WelcomeFrame } from './welcome-frame';
import { useFlagsStore } from '@/stores/flags';

const mockPush = jest.fn();
const mockBack = jest.fn();
let mockStep: string | undefined = '1';
jest.mock('expo-router', () => {
  const { Text } = jest.requireActual<typeof ReactNative>('react-native');
  return {
    useRouter: () => ({ push: mockPush, back: mockBack }),
    useLocalSearchParams: () => ({ step: mockStep }),
    Redirect: ({ href }: { href: string }) => <Text testID="redirect">{href}</Text>,
  };
});
const mockHaptic = jest.fn();
jest.mock('@/lib/haptics', () => ({ useHaptic: () => mockHaptic }));

const NONE: AuthLinks = {};
const ALL: AuthLinks = {
  signIn: '/sign-in',
  emailSignUp: '/email',
  google: '/google',
  apple: '/apple',
  language: '/language',
  terms: '/terms',
  privacy: '/privacy',
};

let reduceMotion = true;
beforeEach(() => {
  mockPush.mockClear();
  mockBack.mockClear();
  mockHaptic.mockClear();
  reduceMotion = true;
  jest
    .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
    .mockImplementation(async () => reduceMotion);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('AUTH_LINKS (GAP-MOD03-91)', () => {
  it('links only the screens this build has (P-0658: sign-in and e-mail sign-up; P-1111: LG1, LG2)', () => {
    expect(AUTH_LINKS).toEqual({
      signIn: '/sign-in',
      emailSignUp: '/email',
      terms: '/legal/terms',
      privacy: '/legal/privacy',
    });
    expect(linkFor('signIn')).toBe('/sign-in');
    expect(linkFor('google')).toBeNull();
    expect(linkFor('terms')).toBe('/legal/terms');
    expect(linkFor('terms', NONE)).toBeNull();
    expect(linkFor('google', ALL)).not.toBeNull();
  });

  it('routes a device with no session to the welcome flow only once A5 has a way in', () => {
    expect(welcomeLeadsIn(NONE)).toBe(false);
    expect(routeFor(destinationFor(null), NONE)).toBeNull();
    // As shipped (P-0658), a device with no session opens A1.
    expect(routeFor(destinationFor(null))).toBe('/welcome/1');
    for (const link of ['emailSignUp', 'google', 'apple', 'signIn'] as const) {
      expect(welcomeLeadsIn({ [link]: '/x' })).toBe(true);
      expect(routeFor(destinationFor(null), { [link]: '/x' })).toBe('/welcome/1');
    }
    expect(welcomeLeadsIn({ terms: '/terms', language: '/language' })).toBe(false);
  });
});

describe('welcome screens A1–A4', () => {
  it('reads the step from the address, and only 1 to 4', () => {
    expect(welcomeStep('2')).toBe(2);
    expect(welcomeStep(['4'])).toBe(4);
    expect(welcomeStep('0')).toBeNull();
    expect(welcomeStep('5')).toBeNull();
    expect(welcomeStep('1.5')).toBeNull();
    expect(welcomeStep(undefined)).toBeNull();
  });

  it('sends an unknown step to A1', async () => {
    mockStep = '9';
    await render(<Welcome />);
    expect(screen.getByTestId('redirect')).toHaveTextContent('/welcome/1');
  });

  it.each([
    ['1', 'Meet real people who won’t waste your time.'],
    ['2', 'Meet your specs'],
    ['3', 'One minute. Then move on.'],
    ['4', 'Verified. Real. Everywhere.'],
  ])('draws step %s with its words', async (step, words) => {
    mockStep = step;
    await render(<Welcome />);
    expect(screen.getByTestId(`welcome.${step}`)).toBeOnTheScreen();
    expect(screen.getByText(words)).toBeOnTheScreen();
  });

  it('A1: the title is "Welcome to" and the wordmark, read as one heading', async () => {
    await render(<WelcomeFrame step={1} links={NONE} />);
    expect(screen.getByRole('header').props.accessibilityLabel).toBe('Welcome to 1minitman');
  });

  it('Get started and Skip open A5; the picture opens the next screen', async () => {
    await render(<WelcomeFrame step={1} links={NONE} />);
    await fireEvent.press(screen.getByTestId('welcome.cta.getStarted'));
    await fireEvent.press(screen.getByTestId('welcome.skip'));
    expect(screen.getByTestId('welcome.hero').props.accessibilityLabel).toBe(
      'Next: Meet your specs',
    );
    await fireEvent.press(screen.getByTestId('welcome.hero'));
    expect(mockPush.mock.calls).toEqual([['/sign-up'], ['/sign-up'], ['/welcome/2']]);
    expect(mockHaptic).toHaveBeenCalledTimes(3);
  });

  it('the dots name each screen and open the others', async () => {
    await render(<WelcomeFrame step={2} links={NONE} />);
    const current = screen.getByTestId('welcome.dot.2');
    expect(current.props.accessibilityLabel).toBe('Screen 2 of 4');
    // P-1075: each dot is a 44 pt target.
    expect(current.props.className).toContain('min-w-touch');
    expect(current.props.className).toContain('min-h-touch');
    expect(current.props.accessibilityState).toEqual({ selected: true });
    await fireEvent.press(current);
    expect(mockPush).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('welcome.dot.4'));
    expect(mockPush).toHaveBeenCalledWith('/welcome/4');
  });

  it('A4 has no Skip and its picture is not a link', async () => {
    await render(<WelcomeFrame step={4} links={NONE} />);
    expect(screen.queryByTestId('welcome.skip')).toBeNull();
    expect(screen.getByTestId('welcome.hero').props.accessibilityRole).toBeUndefined();
  });

  it('shows "I already have an account" only once sign-in is built', async () => {
    await render(<WelcomeFrame step={1} links={NONE} />);
    expect(screen.queryByTestId('welcome.cta.signIn')).toBeNull();
    await render(<WelcomeFrame step={1} links={ALL} />);
    await fireEvent.press(screen.getByTestId('welcome.cta.signIn'));
    expect(mockPush).toHaveBeenCalledWith('/sign-in');
  });
});

describe('A3 intro sample', () => {
  it('shows the ring at 0:42, the reactions, and opens A4 from the ring', async () => {
    mockStep = '3';
    await render(<Welcome />);
    expect(screen.getByTestId('welcome.ring.time')).toHaveTextContent('0:42');
    expect(screen.getByText('1-MINUTE INTRO')).toBeOnTheScreen();
    for (const reaction of ['pass', 'somewhat', 'like']) {
      await fireEvent.press(screen.getByTestId(`reaction.${reaction}`));
    }
    expect(mockPush).not.toHaveBeenCalled();
    const ring = screen.getByTestId('welcome.hero');
    expect(ring.props.accessibilityLabel).toBe('Next: Verified. Real. Everywhere.');
    await fireEvent.press(ring);
    expect(mockPush).toHaveBeenCalledWith('/welcome/4');
  });

  it('counts down once a second, buzzes at ten seconds, and starts again from 1:00', async () => {
    reduceMotion = false;
    jest.useFakeTimers();
    mockStep = '3';
    await render(<Welcome />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      jest.advanceTimersByTime((RING_START_SECONDS - 10) * 1000);
    });
    expect(screen.getByTestId('welcome.ring.time')).toHaveTextContent('0:10');
    expect(mockHaptic).toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(11 * 1000);
    });
    expect(screen.getByTestId('welcome.ring.time')).toHaveTextContent('1:00');
  });

  it('stands still with reduced motion', async () => {
    jest.useFakeTimers();
    mockStep = '3';
    await render(<Welcome />);
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    expect(screen.getByTestId('welcome.ring.time')).toHaveTextContent('0:42');
  });

  it('writes the time as the intro does', () => {
    expect(timeLabel(60)).toBe('1:00');
    expect(timeLabel(9)).toBe('0:09');
    expect(timeLabel(42)).toBe('0:42');
  });
});

describe('A5 sign-up choice', () => {
  it('shows only the choices whose screens are built, and no sign-in line without sign-in', async () => {
    await render(<SignUpStart links={{}} />);
    expect(screen.getByText('Create your account')).toBeOnTheScreen();
    for (const id of ['signUp.email', 'signUp.google', 'signUp.apple', 'signUp.signIn']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(screen.getByTestId('signUp.agree')).toHaveTextContent(
      'By continuing you agree to our Terms and Privacy Policy.',
    );
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it('as shipped (P-0658, P-1111), offers e-mail, sign-in and the legal pages; Google and Apple wait', async () => {
    await render(<SignUp />);
    expect(screen.getByTestId('signUp.email')).toBeOnTheScreen();
    expect(screen.getByTestId('signUp.signIn')).toBeOnTheScreen();
    expect(screen.queryByTestId('signUp.google')).toBeNull();
    expect(screen.queryByTestId('signUp.apple')).toBeNull();
    await fireEvent.press(screen.getByTestId('signUp.email'));
    await fireEvent.press(screen.getByTestId('signUp.signIn'));
    expect(mockPush.mock.calls.flat()).toEqual(['/email', '/sign-in']);
  });

  it('P-1111 (Apple 5.1.1(i)): Terms and Privacy Policy are links that open LG1 and LG2 in the app', async () => {
    await render(<SignUp />);
    const terms = screen.getByTestId('signUp.link.terms');
    const privacy = screen.getByTestId('signUp.link.privacy');
    expect(terms).toHaveTextContent('Terms');
    expect(privacy).toHaveTextContent('Privacy Policy');
    expect(terms.props.accessibilityRole).toBe('link');
    expect(privacy.props.accessibilityRole).toBe('link');
    expect(screen.getByRole('link', { name: 'Terms' })).toBe(terms);
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toBe(privacy);
    await fireEvent.press(terms);
    await fireEvent.press(privacy);
    expect(mockPush.mock.calls.flat()).toEqual(['/legal/terms', '/legal/privacy']);
  });

  it('sign-ups paused (registration.open off, P-0946): says so, offers no way to join, still signs in', async () => {
    useFlagsStore.getState().setFlags({ 'registration.open': false });
    await render(<SignUpStart links={ALL} />);
    expect(screen.getByRole('header')).toHaveTextContent('Sign-ups are paused');
    expect(screen.getByTestId('signUp.paused')).toHaveTextContent(
      'Sign-ups are paused right now. Try again later.',
    );
    for (const id of ['signUp.email', 'signUp.google', 'signUp.apple']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    await fireEvent.press(screen.getByTestId('signUp.signIn'));
    expect(mockPush).toHaveBeenCalledWith('/sign-in');
    useFlagsStore.getState().reset();
  });

  it('opens each choice, the legal pages and sign-in once they are built', async () => {
    await render(<SignUpStart links={ALL} />);
    for (const id of ['signUp.email', 'signUp.google', 'signUp.apple', 'signUp.signIn']) {
      await fireEvent.press(screen.getByTestId(id));
    }
    await fireEvent.press(screen.getByText('Terms'));
    await fireEvent.press(screen.getByText('Privacy Policy'));
    expect(mockPush.mock.calls.flat()).toEqual([
      '/email',
      '/google',
      '/apple',
      '/sign-in',
      '/terms',
      '/privacy',
    ]);
  });

  it('goes back', async () => {
    await render(<SignUpStart links={NONE} />);
    await fireEvent.press(screen.getByTestId('nav.back'));
    expect(mockBack).toHaveBeenCalled();
  });

  it('splits a message around its places', () => {
    expect(splitPlaces('By {terms} and {privacy}.')).toEqual([
      { text: 'By ' },
      { text: '{terms}', place: 'terms' },
      { text: ' and ' },
      { text: '{privacy}', place: 'privacy' },
      { text: '.' },
    ]);
  });
});

import { createTranslator } from '@1minitman/i18n';
import { Text } from '@1minitman/ui-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import { AlertBox, errorMessage, progressSegments, SignUpProgress, TextLink } from './parts';
import { refused } from './test-errors';

const mockRouter = { back: jest.fn(), canGoBack: jest.fn(() => true) };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));

describe('SignUpProgress', () => {
  it('is a labelled 1–10 progress bar with "n/10" and a 44-point Back', async () => {
    await render(<SignUpProgress step={3} />);

    const bar = screen.getByRole('progressbar', { name: 'Sign-up progress' });
    expect(bar.props.accessibilityValue).toEqual({ min: 1, max: 10, now: 3 });
    expect(screen.getByText('3/10')).toBeOnTheScreen();
    const back = screen.getByRole('button', { name: 'Back' });
    expect(back.props.testID).toBe('nav.back');
    expect(back.props.className).toContain('min-w-touch');
    await fireEvent.press(back);
    expect(mockRouter.back).toHaveBeenCalled();
  });
});

describe('SignUpProgress segments (M-E and M-C boards)', () => {
  it('fills three segments, 4 + 4 + 2 steps, drawn 5 : 4 : 3', async () => {
    expect(progressSegments(1)).toEqual([0.25, 0, 0]);
    expect(progressSegments(4)).toEqual([1, 0, 0]);
    expect(progressSegments(6)).toEqual([1, 0.5, 0]);
    expect(progressSegments(9)).toEqual([1, 1, 0.5]);
    expect(progressSegments(10)).toEqual([1, 1, 1]);
    await render(<SignUpProgress step={6} />);
    const widths = [1, 2, 3].map((n) => {
      const segment = screen.getByTestId(`signUp.progress.segment${n}`);
      return [segment.props.style.flex, segment.props.children.props.style.width];
    });
    expect(widths).toEqual([
      [5, '100%'],
      [4, '50%'],
      [3, '0%'],
    ]);
  });
});

describe('TextLink', () => {
  it('is a link with a 44-point target that can be switched off', async () => {
    const onPress = jest.fn();
    await render(<TextLink label="Resend code" onPress={onPress} disabled testID="link" />);
    const link = screen.getByRole('link', { name: 'Resend code' });
    expect(link.props.className).toContain('min-h-touch');
    expect(link.props.accessibilityState).toEqual({ disabled: true });
    await fireEvent.press(link);
    expect(onPress).not.toHaveBeenCalled();
  });
});

describe('errorMessage', () => {
  const t = createTranslator('en');

  it('fills the reference of an internal error', () => {
    expect(errorMessage(t, refused('internal', { status: 500 }))).toBe(
      'We hit a problem on our side. Try again, or contact support and quote reference req_12345678.',
    );
  });

  it('uses the internal wording for a code this build has no words for', () => {
    // P-1335 (TRX-1109): with no reference, the form that names none.
    expect(errorMessage(t, refused('brand_new_code', { requestId: null }))).toBe(
      'We hit a problem on our side. Try again, or contact support.',
    );
  });
});

describe('announcing (review of pull request 358)', () => {
  const os = Platform.OS;
  let announce: jest.SpyInstance;
  beforeEach(() => {
    announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
  });
  afterEach(() => {
    Platform.OS = os;
    announce.mockRestore();
  });

  it('AlertBox: only its message is the alert; what else it holds is outside the live region', async () => {
    Platform.OS = 'ios';
    await render(
      <AlertBox message="Paused." testID="box">
        <Text testID="timer">0:59</Text>
      </AlertBox>,
    );
    expect(screen.getByTestId('box').props.accessibilityLiveRegion).toBeUndefined();
    expect(screen.getByTestId('box.message').props.accessibilityLiveRegion).toBe('assertive');
    expect(screen.getByTestId('box.message').props.className).not.toContain('text-error');
    expect(screen.getByTestId('timer').props.accessibilityLiveRegion).toBeUndefined();
    expect(announce.mock.calls).toEqual([['Paused.']]);
  });
});

import { createTranslator } from '@1minitman/i18n';
import { Text } from '@1minitman/ui-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import {
  AlertBox,
  ErrorText,
  errorMessage,
  SignUpProgress,
  TextLink,
  useAnnounceChange,
} from './parts';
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
    expect(errorMessage(t, refused('brand_new_code', { requestId: null }))).toBe(
      'We hit a problem on our side. Try again, or contact support and quote reference {request_id}.',
    );
  });
});

describe('announcing (review of #358)', () => {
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

  it('ErrorText on iOS: announced once per new text, never for the same text again', async () => {
    Platform.OS = 'ios';
    const view = await render(<ErrorText testID="e">Not right.</ErrorText>);
    await view.rerender(<ErrorText testID="e">Not right.</ErrorText>);
    expect(announce.mock.calls).toEqual([['Not right.']]);
    await view.rerender(<ErrorText testID="e">Still not right.</ErrorText>);
    expect(announce.mock.calls).toEqual([['Not right.'], ['Still not right.']]);
  });

  it('ErrorText on Android: an assertive alert, nothing announced by hand', async () => {
    Platform.OS = 'android';
    await render(<ErrorText testID="e">Not right.</ErrorText>);
    const text = screen.getByTestId('e');
    expect(text.props.accessibilityRole).toBe('alert');
    expect(text.props.accessibilityLiveRegion).toBe('assertive');
    expect(text.props.className).toContain('text-error');
    expect(announce).not.toHaveBeenCalled();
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

  it('useAnnounceChange: silent on the first render, then once per new text, on both platforms', async () => {
    Platform.OS = 'android';
    const Probe = ({ text }: { text: string | null }) => {
      useAnnounceChange(text);
      return null;
    };
    const view = await render(<Probe text="Resend code" />);
    expect(announce).not.toHaveBeenCalled();
    await view.rerender(<Probe text={null} />);
    expect(announce).not.toHaveBeenCalled();
    await view.rerender(<Probe text="Resend code" />);
    await view.rerender(<Probe text="Resend code" />);
    expect(announce.mock.calls).toEqual([['Resend code']]);
  });
});

import { createTranslator } from '@1minitman/i18n';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { errorMessage, SignUpProgress, TextLink } from './parts';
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

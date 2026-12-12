import { render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import { ErrorText, useAnnounceChange } from './feedback';

describe('feedback: announcing errors and changes', () => {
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

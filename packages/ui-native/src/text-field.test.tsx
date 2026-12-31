import { fireEvent, render, screen } from '@testing-library/react-native';
import { palette } from '@1minitman/tokens';
import { AccessibilityInfo, Platform } from 'react-native';
import { useState } from 'react';
import { themes } from '@1minitman/tokens';
import { TextField } from './text-field';

const toggle = {
  showText: 'Show',
  hideText: 'Hide',
  showLabel: 'Show passwords',
  hideLabel: 'Hide passwords',
  testID: 'field.toggle',
};

describe('TextField', () => {
  it('names the input by its label and passes the autofill hints through', async () => {
    const onChangeText = jest.fn();
    await render(
      <TextField
        label="Email"
        hint="No spam."
        autoComplete="email"
        textContentType="emailAddress"
        keyboardType="email-address"
        value=""
        onChangeText={onChangeText}
        testID="field"
      />,
    );

    const input = screen.getByLabelText('Email');
    expect(input.props.testID).toBe('field');
    expect(input.props.autoComplete).toBe('email');
    expect(input.props.textContentType).toBe('emailAddress');
    expect(input.props.accessibilityHint).toBe('No spam.');
    expect(screen.getByTestId('field.hint')).toHaveTextContent('No spam.');
    expect(screen.getByText('Email')).toBeOnTheScreen();
    await fireEvent.changeText(input, 'a@b.co');
    expect(onChangeText).toHaveBeenCalledWith('a@b.co');
  });

  it('shows an error as an alert in place of the hint and marks the input', async () => {
    await render(<TextField label="Email" hint="No spam." error="Not right." testID="field" />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Not right.');
    expect(alert.props.testID).toBe('field.error');
    expect(screen.queryByTestId('field.hint')).toBeNull();
    const input = screen.getByLabelText('Email');
    expect(input.props['aria-invalid']).toBe(true);
    expect(input.props.accessibilityHint).toBe('Not right.');
  });

  it('has neither hint nor error when none is given', async () => {
    await render(<TextField label="Last name" testID="field" />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('field.hint')).toBeNull();
    expect(screen.getByLabelText('Last name').props['aria-invalid']).toBeUndefined();
  });

  it('masks a secure value and shows it with its own Show / Hide control', async () => {
    await render(<TextField label="Password" secure toggle={toggle} testID="field" />);

    expect(screen.getByLabelText('Password').props.secureTextEntry).toBe(true);
    const control = screen.getByRole('button', { name: 'Show passwords' });
    expect(control).toHaveTextContent('Show');
    await fireEvent.press(control);
    expect(screen.getByLabelText('Password').props.secureTextEntry).toBe(false);
    expect(screen.getByRole('button', { name: 'Hide passwords' })).toHaveTextContent('Hide');
  });

  it('has no control on a secure field without toggle words', async () => {
    await render(<TextField label="Confirm" secure testID="field" />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByLabelText('Confirm').props.secureTextEntry).toBe(true);
  });

  it('lets one control show several fields when the state is passed in', async () => {
    const Pair = () => {
      const [shown, setShown] = useState(false);
      return (
        <>
          <TextField
            label="Password"
            secure
            toggle={toggle}
            revealed={shown}
            onRevealedChange={setShown}
            testID="one"
          />
          <TextField label="Confirm" secure revealed={shown} testID="two" />
        </>
      );
    };
    await render(<Pair />);

    await fireEvent.press(screen.getByTestId('field.toggle'));
    expect(screen.getByLabelText('Password').props.secureTextEntry).toBe(false);
    expect(screen.getByLabelText('Confirm').props.secureTextEntry).toBe(false);
  });

  describe('announcing the error (review of pull request 357)', () => {
    const os = Platform.OS;
    afterEach(() => {
      Platform.OS = os;
      jest.restoreAllMocks();
    });
    const Field = ({ error }: { error: string | null }) => (
      <TextField label="Email" error={error} value="" onChangeText={() => {}} testID="field" />
    );

    it('on iOS, each new error is announced, and none when there is no error', async () => {
      Platform.OS = 'ios';
      const announce = jest
        .spyOn(AccessibilityInfo, 'announceForAccessibility')
        .mockImplementation(() => {});
      const view = await render(<Field error={null} />);
      expect(announce).not.toHaveBeenCalled();
      await view.rerender(<Field error="Pick a day." />);
      expect(announce).toHaveBeenLastCalledWith('Pick a day.');
      await view.rerender(<Field error="Too long." />);
      expect(announce).toHaveBeenLastCalledWith('Too long.');
      expect(announce).toHaveBeenCalledTimes(2);
    });

    it('on Android, the error is an assertive live region and nothing is announced by hand', async () => {
      Platform.OS = 'android';
      const announce = jest
        .spyOn(AccessibilityInfo, 'announceForAccessibility')
        .mockImplementation(() => {});
      await render(<Field error="Pick a day." />);
      expect(screen.getByTestId('field.error').props.accessibilityLiveRegion).toBe('assertive');
      expect(announce).not.toHaveBeenCalled();
    });
  });

  it('keeps the label as the accessible name even if an aria-label is passed', async () => {
    const props = { 'aria-label': 'Something else' } as unknown as Record<string, never>;
    await render(
      <TextField label="Email" value="" onChangeText={() => {}} testID="field" {...props} />,
    );
    const input = screen.getByTestId('field');
    expect(input.props.accessibilityLabel).toBe('Email');
    expect(input.props['aria-label']).toBe('Email');
  });

  it('grows with the text and shows its placeholder in fg-3, multiline from the top (P-1075)', async () => {
    await render(
      <TextField label="Message" placeholder="Say hello" multiline value="" testID="field" />,
    );
    const input = screen.getByLabelText('Message');
    expect(input.props.placeholderTextColor).toBe(themes.light['fg-3']);
    expect(input.props.textAlignVertical).toBe('top');
    expect(input.props.className).toContain('min-h-12');
    expect(input.props.className).not.toMatch(/(^| )h-\d/);
  });

  it('a caller can still set its own placeholder colour', async () => {
    await render(
      <TextField
        label="Code"
        placeholder="000"
        placeholderTextColor={palette.n500}
        value=""
        testID="f"
      />,
    );
    expect(screen.getByLabelText('Code').props.placeholderTextColor).toBe(palette.n500);
  });
});

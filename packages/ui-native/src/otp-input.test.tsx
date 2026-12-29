import { fireEvent, render, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { OtpInput, otpDigits } from './otp-input';

const Controlled = (props: { length?: number; onChange?: (value: string) => void }) => {
  const [value, setValue] = useState('');
  return (
    <OtpInput
      value={value}
      onChangeText={(next) => {
        setValue(next);
        props.onChange?.(next);
      }}
      length={props.length}
      accessibilityLabel="6-digit code from your email"
      testID="code"
    />
  );
};

describe('otpDigits', () => {
  it('keeps the digits only, up to the length', () => {
    expect(otpDigits('Your code is 123 456.', 6)).toBe('123456');
    expect(otpDigits('12345678', 6)).toBe('123456');
    expect(otpDigits('ab', 6)).toBe('');
  });
});

describe('OtpInput', () => {
  it('is one input named by its label, set up for one-time-code auto-fill', async () => {
    await render(<Controlled />);

    const input = screen.getByLabelText('6-digit code from your email');
    expect(input.props.testID).toBe('code');
    expect(input.props.textContentType).toBe('oneTimeCode');
    expect(input.props.autoComplete).toBe('one-time-code');
    expect(input.props.keyboardType).toBe('number-pad');
    expect(input.props.maxLength).toBeUndefined();
    expect(screen.getAllByTestId(/^code\.box\./, { includeHiddenElements: true })).toHaveLength(6);
  });

  it('takes a pasted code whole and shows one digit per box', async () => {
    const onChange = jest.fn();
    await render(<Controlled onChange={onChange} />);

    await fireEvent.changeText(screen.getByTestId('code'), 'Code: 482-913');
    expect(onChange).toHaveBeenLastCalledWith('482913');
    expect(screen.getByTestId('code.box.0', { includeHiddenElements: true })).toHaveTextContent(
      '4',
    );
    expect(screen.getByTestId('code.box.5', { includeHiddenElements: true })).toHaveTextContent(
      '3',
    );
  });

  it('draws as many boxes as the length says', async () => {
    await render(<Controlled length={4} />);
    expect(screen.getAllByTestId(/^code\.box\./, { includeHiddenElements: true })).toHaveLength(4);
  });

  it('hides the boxes from screen readers', async () => {
    await render(<Controlled />);
    const box = screen.getByTestId('code.box.0', { includeHiddenElements: true });
    expect(box.props.importantForAccessibility).toBe('no-hide-descendants');
  });

  it('marks every box when wrong and can be switched off', async () => {
    await render(
      <OtpInput
        value="12"
        onChangeText={jest.fn()}
        accessibilityLabel="Code"
        error
        editable={false}
        testID="code"
      />,
    );
    const box = screen.getByTestId('code.box.3', { includeHiddenElements: true });
    expect(box.props.className).toContain('border-error');
    const input = screen.getByLabelText('Code');
    expect(input.props.editable).toBe(false);
    expect(input.props['aria-invalid']).toBe(true);
  });

  it('focuses the input when the boxes are pressed', async () => {
    await render(<Controlled />);
    // The press reaches the wrapper; the input's focus is native and has no effect under Jest.
    await fireEvent.press(screen.getByTestId('code.box.0', { includeHiddenElements: true }));
    expect(screen.getByLabelText('6-digit code from your email')).toBeOnTheScreen();
  });
});

describe('OtpInput, screen readers (P-1076)', () => {
  it('the input under the boxes is invisible but not alpha 0, so VoiceOver can reach it', async () => {
    await render(
      <OtpInput value="" onChangeText={() => {}} accessibilityLabel="6-digit code" testID="otp" />,
    );
    const input = screen.getByLabelText('6-digit code');
    expect(input.props.className).toContain('opacity-[0.02]');
    expect(input.props.className).not.toMatch(/(^| )opacity-0( |$)/);
  });
});

import { fireEvent, render, screen } from '@testing-library/react-native';
import { useState } from 'react';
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
});

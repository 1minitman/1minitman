import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { refused } from '@/components/sign-up/test-errors';
import { clientError, type AppError } from '@/lib/errors';
import { AppealForm } from './appeal-form';

// P-1012 (TRX-788, X2): a 422 on the appeal's text says what is wrong with it.
const renderForm = async (send: jest.Mock) =>
  render(
    <AppealForm
      title="Tell us your side"
      sendLabel="Send"
      disabled={false}
      send={send}
      onSent={jest.fn()}
      testID="appeal"
    />,
  );

describe('AppealForm refusals (P-1012)', () => {
  it("shows a 422's field message for the text, and the refusal's own wording otherwise", async () => {
    const send = jest
      .fn()
      .mockRejectedValueOnce(
        refused('validation', {
          fields: [{ path: 'text', code: 'contact_details', message: 'x' }] as AppError['fields'],
        }),
      )
      .mockRejectedValueOnce(refused('rate_limited', { status: 429, retryAfterSeconds: 12 }));
    await renderForm(send);
    await fireEvent.changeText(screen.getByTestId('appeal.text'), 'Call me on 0800');
    await act(async () => fireEvent.press(screen.getByTestId('appeal.send')));
    expect(screen.getByTestId('appeal.error')).toHaveTextContent(/contact details/i);
    await act(async () => fireEvent.press(screen.getByTestId('appeal.send')));
    expect(screen.getByTestId('appeal.error')).toHaveTextContent(/12/);
    expect(screen.getByTestId('appeal.error')).not.toHaveTextContent(/\{seconds\}/);
  });
});

describe('AppealForm: the appeal is over (P-1028, TRX-804, M12)', () => {
  it.each([
    ['already_requested', 409, "You've already appealed this decision."],
    ['window_closed', 410, 'The time to appeal this decision has passed.'],
  ])('%s says so in appeal words and tells the screen', async (reason, status, words) => {
    const onEnded = jest.fn();
    await render(
      <AppealForm
        title="Tell us your side"
        sendLabel="Send"
        disabled={false}
        send={jest.fn().mockRejectedValue(refused(reason, { status }))}
        onSent={jest.fn()}
        onEnded={onEnded}
        testID="appeal"
      />,
    );
    await fireEvent.changeText(screen.getByTestId('appeal.text'), 'My side');
    await act(async () => fireEvent.press(screen.getByTestId('appeal.send')));
    expect(onEnded).toHaveBeenCalledWith(reason);
    expect(screen.getByTestId('appeal.error')).toHaveTextContent(words);
    expect(screen.getByTestId('appeal.error')).not.toHaveTextContent(/undo/);
  });
});

describe('AppealForm: one Idempotency-Key per appeal (P-1168)', () => {
  it('the same text again keeps its key; an edited text is a new appeal with a new key', async () => {
    const send = jest
      .fn()
      .mockRejectedValueOnce(clientError('timeout'))
      .mockRejectedValueOnce(clientError('timeout'))
      .mockRejectedValueOnce(clientError('timeout'));
    await renderForm(send);
    await fireEvent.changeText(screen.getByTestId('appeal.text'), 'My side');
    await act(async () => fireEvent.press(screen.getByTestId('appeal.send')));
    await act(async () => fireEvent.press(screen.getByTestId('appeal.send')));
    await fireEvent.changeText(screen.getByTestId('appeal.text'), 'My side, again');
    await act(async () => fireEvent.press(screen.getByTestId('appeal.send')));
    const keys = send.mock.calls.map(([, key]) => key as string);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(send.mock.calls.map(([text]) => text)).toEqual(['My side', 'My side', 'My side, again']);
  });
});

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type FormEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from '../components/button';
import { Dialog } from '../components/dialog';
import { Field } from '../components/field';
import { TextArea, TextInput } from '../components/input';
import { SegmentedControl } from '../components/segmented-control';
import {
  ERROR_SUMMARY_ATTRIBUTE,
  focusFirstInvalid,
  useGroupError,
  useInvalidSubmit,
} from './invalid-submit';

// P-1079 (TRX-855): a refused send moves focus to what needs fixing.

const TwoFields = ({ summary = false }: { summary?: boolean }) => {
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const { focusInvalid } = useInvalidSubmit();
  const nameError = shown && name === '' ? 'Write a name.' : undefined;
  const reasonError = shown && reason.length < 5 ? 'Write a reason of 5 or more.' : undefined;
  const send = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    if (name === '' || reason.length < 5) focusInvalid();
  };
  return (
    <form noValidate onSubmit={send}>
      {summary && (nameError || reasonError) ? (
        <div {...{ [ERROR_SUMMARY_ATTRIBUTE]: '' }} tabIndex={-1}>
          Fields that need fixing
        </div>
      ) : null}
      <Field label="Name" error={nameError}>
        {(control) => (
          <TextInput {...control} value={name} onChange={(event) => setName(event.target.value)} />
        )}
      </Field>
      <Field label="Reason" error={reasonError}>
        {(control) => (
          <TextArea
            {...control}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        )}
      </Field>
      <Button type="submit">Send</Button>
    </form>
  );
};

describe('useInvalidSubmit', () => {
  it('moves focus to the first invalid field, whose error is its description', async () => {
    const user = userEvent.setup();
    render(<TwoFields />);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    const name = screen.getByRole('textbox', { name: 'Name' });
    expect(name).toHaveFocus();
    expect(name).toHaveAccessibleDescription('Write a name.');

    await user.type(name, 'Ada');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByRole('textbox', { name: 'Reason' })).toHaveFocus();
  });

  it('moves focus to the error summary when the form has one', async () => {
    const user = userEvent.setup();
    render(<TwoFields summary />);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByText('Fields that need fixing')).toHaveFocus();
  });

  it('finds the field inside the dialog that was refused', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const Reason = () => {
      const [reason, setReason] = useState('');
      const [shown, setShown] = useState(false);
      const { focusInvalid } = useInvalidSubmit();
      return (
        <Dialog
          open
          onOpenChange={() => undefined}
          title="Claim"
          footer={
            <Button
              onClick={() => {
                setShown(true);
                if (reason.length >= 5) onConfirm(reason);
                else focusInvalid();
              }}
            >
              Claim
            </Button>
          }
        >
          <Field label="Reason" error={shown && reason.length < 5 ? 'Too short.' : undefined}>
            {(control) => (
              <TextArea
                {...control}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            )}
          </Field>
        </Dialog>
      );
    };
    render(<Reason />);
    await user.click(screen.getByRole('button', { name: 'Claim' }));
    expect(screen.getByRole('textbox', { name: 'Reason' })).toHaveFocus();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('uses the scope it is given, and leaves focus alone when nothing there is invalid', async () => {
    const user = userEvent.setup();
    const Panel = () => {
      const { scopeRef, focusInvalid } = useInvalidSubmit<HTMLDivElement>();
      return (
        <>
          <input aria-label="Elsewhere" aria-invalid="true" />
          <div ref={scopeRef}>
            <input aria-label="Here" />
            <button type="button" onClick={focusInvalid}>
              Send
            </button>
          </div>
        </>
      );
    };
    render(<Panel />);
    const send = screen.getByRole('button', { name: 'Send' });
    await user.click(send);
    expect(send).toHaveFocus();
  });
});

describe('focusFirstInvalid', () => {
  it('focuses the chosen radio of an invalid group, or its first control', () => {
    render(
      <>
        <div data-testid="plan">
          <fieldset aria-invalid="true">
            <legend>Plan</legend>
            <input type="radio" name="plan" aria-label="End now" />
            <input type="radio" name="plan" aria-label="Keep" defaultChecked />
          </fieldset>
        </div>
        <div data-testid="kind">
          <div role="group" aria-invalid="true">
            <button type="button" disabled>
              Off
            </button>
            <button type="button">On</button>
          </div>
        </div>
      </>,
    );
    expect(focusFirstInvalid(screen.getByTestId('plan'))).toBe(
      screen.getByRole('radio', { name: 'Keep' }),
    );
    expect(screen.getByRole('radio', { name: 'Keep' })).toHaveFocus();
    expect(focusFirstInvalid(screen.getByTestId('kind'))).toBe(
      screen.getByRole('button', { name: 'On' }),
    );
  });

  it('returns null when nothing is invalid or nothing in the group can take focus', () => {
    render(
      <>
        <div data-testid="clean">
          <input aria-label="Fine" />
        </div>
        <div data-testid="empty">
          <fieldset aria-invalid="true">
            <legend>Nothing to choose</legend>
          </fieldset>
        </div>
      </>,
    );
    expect(focusFirstInvalid(screen.getByTestId('clean'))).toBeNull();
    expect(focusFirstInvalid(screen.getByTestId('empty'))).toBeNull();
  });
});

describe('useGroupError', () => {
  const Group = ({ error }: { error?: string }) => {
    const wired = useGroupError(error);
    return (
      <>
        <SegmentedControl
          label="Status"
          options={[
            { value: 'live', label: 'Live' },
            { value: 'paused', label: 'Paused' },
          ]}
          value="live"
          onChange={() => undefined}
          {...wired.group}
        />
        {error ? <p id={wired.errorId}>{error}</p> : null}
      </>
    );
  };

  it('marks the group invalid and described by its error', () => {
    render(<Group error="Choose a status." />);
    const group = screen.getByRole('group', { name: 'Status' });
    expect(group).toHaveAttribute('aria-invalid', 'true');
    expect(group).toHaveAccessibleDescription('Choose a status.');
  });

  it('adds nothing while there is no error', () => {
    render(<Group />);
    const group = screen.getByRole('group', { name: 'Status' });
    expect(group).not.toHaveAttribute('aria-invalid');
    expect(group).not.toHaveAttribute('aria-describedby');
  });
});

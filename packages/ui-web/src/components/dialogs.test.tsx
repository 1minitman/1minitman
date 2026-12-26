import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from './button';
import { ConfirmDialog, type ConfirmDialogProps } from './confirm-dialog';
import { DetailDrawer } from './detail-drawer';
import { StepUpDialog } from './step-up-dialog';

const reason = {
  label: 'Reason',
  requirement: 'Required · shown in the audit log',
  minLength: 10,
  maxLength: 500,
  tooShortMessage: 'Reason needs at least 10 characters.',
  tooLongMessage: 'Reason can have at most 500 characters.',
};

const Harness = (props: Partial<ConfirmDialogProps> & { onConfirm: (reason: string) => void }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Ban member</Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Ban Ifeoma (…5a07)?"
        description="She is signed out everywhere. Bans are permanent unless an appeal succeeds."
        labels={{ confirm: 'Send ban for approval', cancel: 'Cancel' }}
        {...props}
      />
    </>
  );
};

describe('ConfirmDialog', () => {
  it('is an alert dialog named by the action and target, describing the consequence', async () => {
    const user = userEvent.setup();
    render(<Harness onConfirm={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Ban member' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Ban Ifeoma (…5a07)?' });
    expect(dialog).toHaveAccessibleDescription(expect.stringContaining('signed out everywhere'));
  });

  it('shows the fields an action needs besides the reason, above it', async () => {
    const user = userEvent.setup();
    render(
      <Harness onConfirm={vi.fn()}>
        <label>
          New end date
          <input type="date" />
        </label>
      </Harness>,
    );
    await user.click(screen.getByRole('button', { name: 'Ban member' }));
    expect(
      within(screen.getByRole('alertdialog')).getByLabelText('New end date'),
    ).toBeInTheDocument();
  });

  it('puts the first focus on Cancel when the action is destructive', async () => {
    const user = userEvent.setup();
    render(<Harness destructive onConfirm={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Ban member' }));
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('Esc closes and gives focus back to the control that opened it', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<Harness destructive onConfirm={onConfirm} />);
    const opener = screen.getByRole('button', { name: 'Ban member' });
    await user.click(opener);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Focus is handed back just after the dialog leaves the page.
    await waitFor(() => expect(opener).toHaveFocus());
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('moves focus to the main region when the control that opened it is gone', async () => {
    const user = userEvent.setup();
    const Removed = () => {
      const [open, setOpen] = useState(false);
      const [present, setPresent] = useState(true);
      return (
        <main>
          {present ? <Button onClick={() => setOpen(true)}>Remove row</Button> : null}
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Remove this row?"
            description="The row is removed."
            labels={{ confirm: 'Remove', cancel: 'Cancel' }}
            onConfirm={() => {
              setPresent(false);
              setOpen(false);
            }}
          />
        </main>
      );
    };
    render(<Removed />);
    await user.click(screen.getByRole('button', { name: 'Remove row' }));
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
    expect(screen.getByRole('main')).toHaveAttribute('tabindex', '-1');
  });

  // P-1079 (TRX-855): a menu item that closes its list before the dialog opens leaves `<body>`
  // focused; that is not an opener to go back to.
  it('moves focus to the main region when the opener was gone before it opened', async () => {
    const user = userEvent.setup();
    const FromMenu = () => {
      const [open, setOpen] = useState(false);
      const [menu, setMenu] = useState(true);
      return (
        <main>
          {menu ? (
            <Button
              onClick={() => {
                setMenu(false);
                setOpen(true);
              }}
            >
              Restrict
            </Button>
          ) : null}
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Restrict this member?"
            description="They lose the scopes chosen."
            labels={{ confirm: 'Restrict', cancel: 'Cancel' }}
            onConfirm={() => setOpen(false)}
          />
        </main>
      );
    };
    render(<FromMenu />);
    await user.click(screen.getByRole('button', { name: 'Restrict' }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
    expect(document.body).not.toHaveFocus();
  });

  // P-1079 (TRX-855): the opener is still there when the dialog closes, then the page reads its
  // data again and the opener's row goes.
  it('moves focus to the main region when the opener goes just after it closes', async () => {
    const user = userEvent.setup();
    // The test removes the opener itself (a re-render without it) once focus is back on it, so
    // no timer races a slow run.
    const RemovedLater = ({ present }: { present: boolean }) => {
      const [open, setOpen] = useState(false);
      return (
        <main>
          {present ? <Button onClick={() => setOpen(true)}>Remove Laptop</Button> : null}
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Remove Laptop?"
            description="You can no longer sign in with it."
            labels={{ confirm: 'Remove', cancel: 'Cancel' }}
            onConfirm={() => setOpen(false)}
          />
        </main>
      );
    };
    const { rerender } = render(<RemovedLater present />);
    await user.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove Laptop' })).toHaveFocus(),
    );
    rerender(<RemovedLater present={false} />);
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('refuses a missing or too short reason, then sends the trimmed reason', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<Harness destructive reason={reason} onConfirm={onConfirm} />);
    await user.click(screen.getByRole('button', { name: 'Ban member' }));

    await user.click(screen.getByRole('button', { name: 'Send ban for approval' }));
    const field = screen.getByRole('textbox', { name: 'Reason' });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(field).toHaveFocus();
    expect(field).toHaveAccessibleDescription(expect.stringContaining('at least 10 characters'));

    await user.type(field, '  Money requests after a warning.  ');
    expect(field).not.toHaveAttribute('aria-invalid');
    await user.click(screen.getByRole('button', { name: 'Send ban for approval' }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('Money requests after a warning.');
  });

  it('counts the reason limit at its boundary: 500 passes, 501 is refused', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<Harness reason={reason} onConfirm={onConfirm} />);
    await user.click(screen.getByRole('button', { name: 'Ban member' }));
    const field = screen.getByRole('textbox', { name: 'Reason' });
    await user.click(field);
    await user.paste('x'.repeat(501));
    await user.click(screen.getByRole('button', { name: 'Send ban for approval' }));
    expect(onConfirm).not.toHaveBeenCalled();
    await user.type(field, '{Backspace}');
    await user.click(screen.getByRole('button', { name: 'Send ban for approval' }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('x'.repeat(500));
  });

  it('keeps an irreversible action off until the target is typed, and says why', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <Harness
        destructive
        typedConfirmation={{
          label: 'Type the short id 7b2e to confirm',
          expected: '7b2e',
          lockedHint: 'Erase stays off until the short id matches.',
        }}
        labels={{ confirm: 'Erase on 3 Dec', cancel: 'Cancel' }}
        onConfirm={onConfirm}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Ban member' }));
    const confirm = screen.getByRole('button', { name: 'Erase on 3 Dec' });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    expect(confirm).toHaveAccessibleDescription('Erase stays off until the short id matches.');

    await user.type(
      screen.getByRole('textbox', { name: 'Type the short id 7b2e to confirm' }),
      '7b2',
    );
    await user.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();

    await user.type(
      screen.getByRole('textbox', { name: 'Type the short id 7b2e to confirm' }),
      'E ',
    );
    expect(confirm).not.toHaveAttribute('aria-disabled');
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('');
  });

  it('acts once on a double click while the write is in flight', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<Harness busy onConfirm={onConfirm} />);
    await user.click(screen.getByRole('button', { name: 'Ban member' }));
    await user.dblClick(screen.getByRole('button', { name: 'Send ban for approval' }));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('starts clean each time it opens', async () => {
    const user = userEvent.setup();
    render(<Harness reason={reason} onConfirm={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Ban member' }));
    await user.type(screen.getByRole('textbox', { name: 'Reason' }), 'About another member');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Ban member' }));
    expect(screen.getByRole('textbox', { name: 'Reason' })).toHaveValue('');
  });
});

describe('StepUpDialog', () => {
  const labels = {
    usePasskey: 'Use your passkey',
    or: 'or enter a code',
    codeLabel: '6-digit code from your authenticator app',
    codeHint: 'Each code is usable once.',
    confirmCode: 'Confirm code',
    cancel: 'Cancel',
  };
  const view = (overrides = {}) => {
    const handlers = { onUsePasskey: vi.fn(), onSubmitCode: vi.fn(), onOpenChange: vi.fn() };
    render(
      <StepUpDialog
        open
        title="Confirm it's you"
        description="Revealing a phone number needs a fresh check."
        passkeyAvailable
        codeAvailable
        labels={labels}
        {...handlers}
        {...overrides}
      />,
    );
    return handlers;
  };

  it('offers a passkey and one code field that takes paste and autofill, and never a password', () => {
    view();
    expect(screen.getByRole('dialog', { name: "Confirm it's you" })).toBeVisible();
    const code = screen.getByRole('textbox', { name: '6-digit code from your authenticator app' });
    expect(code).toHaveAttribute('autocomplete', 'one-time-code');
    expect(code).toHaveAttribute('inputmode', 'numeric');
    expect(screen.queryByLabelText(/password/i)).toBeNull();
  });

  it('keeps digits only, and submits only a complete code', async () => {
    const user = userEvent.setup();
    const { onSubmitCode } = view();
    const code = screen.getByRole('textbox', { name: '6-digit code from your authenticator app' });
    await user.click(code);
    await user.paste('48 1-9');
    expect(code).toHaveValue('4819');
    await user.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect(onSubmitCode).not.toHaveBeenCalled();
    await user.type(code, '02x7');
    expect(code).toHaveValue('481902');
    await user.keyboard('{Enter}');
    expect(onSubmitCode).toHaveBeenCalledExactlyOnceWith('481902');
  });

  it('shows only the factors the admin has', async () => {
    const user = userEvent.setup();
    const { onUsePasskey } = view({ codeAvailable: false, error: 'Passkey cancelled. Try again.' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Passkey cancelled. Try again.');
    await user.click(screen.getByRole('button', { name: 'Use your passkey' }));
    expect(onUsePasskey).toHaveBeenCalledOnce();
  });

  it('asks which authenticator app the code is from only when there is more than one', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const choice = (options: { value: string; label: string }[]) => ({
      label: 'Authenticator app',
      value: options[0]!.value,
      options,
      onChange,
    });
    const { unmount } = render(
      <StepUpDialog
        open
        title="Confirm it's you"
        description="Needed to end this session."
        passkeyAvailable={false}
        codeAvailable
        labels={labels}
        factorChoice={choice([{ value: 'a', label: 'Work phone' }])}
        onUsePasskey={vi.fn()}
        onSubmitCode={vi.fn()}
        onOpenChange={vi.fn()}
      />,
    );
    expect(screen.queryByRole('combobox')).toBeNull();
    unmount();
    view({
      factorChoice: choice([
        { value: 'a', label: 'Work phone' },
        { value: 'b', label: 'Tablet' },
      ]),
    });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Authenticator app' }), 'Tablet');
    expect(onChange).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('shows a notice above the factors, and while paused nothing can be tried but Cancel works', async () => {
    const user = userEvent.setup();
    const { onUsePasskey, onSubmitCode, onOpenChange } = view({
      notice: <p role="alert">Too many tries. Try again at 21:44.</p>,
      disabled: true,
      'data-testid': 'step-up',
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Too many tries. Try again at 21:44.');
    expect(screen.getByTestId('step-up.passkey')).toBeDisabled();
    expect(screen.getByTestId('step-up.confirm')).toBeDisabled();
    expect(screen.getByTestId('step-up.code')).toHaveAttribute('readonly');
    await user.type(screen.getByTestId('step-up.code'), '481902{Enter}');
    expect(onUsePasskey).not.toHaveBeenCalled();
    expect(onSubmitCode).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('step-up.cancel'));
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe('DetailDrawer', () => {
  it('is a titled dialog that Esc and the close button close', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <DetailDrawer
        open
        onOpenChange={onOpenChange}
        title="Zara Bello"
        closeLabel="Close panel"
        status={<span>Active</span>}
        actions={<a href="/members/7d10">Open full page</a>}
      >
        <p>Details</p>
      </DetailDrawer>,
    );
    expect(screen.getByRole('dialog', { name: 'Zara Bello' })).toHaveTextContent('Active');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(onOpenChange).toHaveBeenNthCalledWith(1, false);
    expect(onOpenChange).toHaveBeenNthCalledWith(2, false);
  });
});

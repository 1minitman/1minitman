import { KeyRound, ShieldCheck } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from './button';
import { Dialog } from './dialog';
import { Field } from './field';
import { TextInput } from './input';

/** A TOTP code is six digits (admin spec A02). */
const CODE_LENGTH = 6;

export interface StepUpDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "Confirm it's you" */
  title: string;
  /** Names the action that needs the fresh check. */
  description: ReactNode;
  /** Offer the passkey button (the admin has a WebAuthn factor and the browser supports it). */
  passkeyAvailable: boolean;
  /** Offer the authenticator code field (the admin has a TOTP factor). */
  codeAvailable: boolean;
  labels: {
    usePasskey: string;
    /** The divider between the two factors ("or enter a code"). */
    or: string;
    codeLabel: string;
    codeHint: string;
    confirmCode: string;
    cancel: string;
  };
  /** A failure message from the caller (wrong code, passkey cancelled). */
  error?: ReactNode;
  busy?: boolean;
  onUsePasskey: () => void;
  onSubmitCode: (code: string) => void;
}

/**
 * Fresh MFA before a sensitive action. This is the frame only (MOD-00): the factors, the
 * request and the resume of the original action are wired in MOD-01 (admin spec A03). A
 * password is never offered here. The code is one field, not six boxes, so paste and
 * autofill work.
 */
export const StepUpDialog = ({
  open,
  onOpenChange,
  title,
  description,
  passkeyAvailable,
  codeAvailable,
  labels,
  error,
  busy = false,
  onUsePasskey,
  onSubmitCode,
}: StepUpDialogProps) => {
  const [code, setCode] = useState('');
  // Each opening starts with an empty code field.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setCode('');
  }
  const complete = code.length === CODE_LENGTH;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        <span className="flex items-center gap-2">
          <ShieldCheck aria-hidden focusable={false} className="size-6 shrink-0" />
          {title}
        </span>
      }
      description={description}
      dismissOnOutsideClick={false}
      className="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {labels.cancel}
          </Button>
          {codeAvailable ? (
            <Button
              variant={passkeyAvailable ? 'secondary' : 'primary'}
              type="submit"
              form="step-up-code"
              loading={busy}
            >
              {labels.confirmCode}
            </Button>
          ) : null}
        </>
      }
    >
      {passkeyAvailable ? (
        <Button className="w-full" onClick={onUsePasskey} loading={busy && !codeAvailable}>
          <KeyRound aria-hidden focusable={false} className="size-4" />
          {labels.usePasskey}
        </Button>
      ) : null}
      {passkeyAvailable && codeAvailable ? (
        <p className="flex items-center gap-3 text-body-sm text-fg-2">
          <span aria-hidden className="h-px flex-1 bg-border" />
          {labels.or}
          <span aria-hidden className="h-px flex-1 bg-border" />
        </p>
      ) : null}
      {codeAvailable ? (
        <form
          id="step-up-code"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (complete && !busy) onSubmitCode(code);
          }}
        >
          <Field label={labels.codeLabel} hint={labels.codeHint} error={error}>
            {(control) => (
              <TextInput
                {...control}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={CODE_LENGTH}
                frameClassName="w-48"
                className="font-code text-h3 tracking-widest"
                value={code}
                onChange={(event) =>
                  setCode(event.target.value.replace(/\D/g, '').slice(0, CODE_LENGTH))
                }
              />
            )}
          </Field>
        </form>
      ) : error ? (
        <p role="alert" className="text-body-sm font-bold">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
};

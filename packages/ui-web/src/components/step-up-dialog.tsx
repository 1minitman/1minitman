import { KeyRound, ShieldCheck } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from './button';
import { Dialog } from './dialog';
import { Field } from './field';
import { Select, TextInput } from './input';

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
  /**
   * A message above the factors, for what is not about the code typed: too many tries, a
   * passkey the browser cannot use. The caller passes a `Notice`.
   */
  notice?: ReactNode;
  /**
   * Which authenticator app the code is from, when the admin has more than one: the API checks
   * a code against one named factor.
   */
  factorChoice?: {
    label: string;
    value: string;
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
  };
  /** Nothing can be tried for now (a pause after too many wrong codes). Cancel still works. */
  disabled?: boolean;
  busy?: boolean;
  /** The dialog's id for tests; the controls inside take it as a prefix. */
  'data-testid'?: string;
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
  notice,
  factorChoice,
  disabled = false,
  busy = false,
  onUsePasskey,
  onSubmitCode,
  'data-testid': testId,
}: StepUpDialogProps) => {
  const id = (part: string) => (testId ? `${testId}.${part}` : undefined);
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
      data-testid={testId}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} data-testid={id('cancel')}>
            {labels.cancel}
          </Button>
          {codeAvailable ? (
            <Button
              variant={passkeyAvailable ? 'secondary' : 'primary'}
              type="submit"
              form="step-up-code"
              loading={busy}
              disabled={disabled}
              data-testid={id('confirm')}
            >
              {labels.confirmCode}
            </Button>
          ) : null}
        </>
      }
    >
      {notice}
      {passkeyAvailable ? (
        <Button
          className="w-full"
          onClick={onUsePasskey}
          loading={busy && !codeAvailable}
          disabled={disabled}
          data-testid={id('passkey')}
        >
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
            if (complete && !busy && !disabled) onSubmitCode(code);
          }}
          className="flex flex-col gap-4"
        >
          {factorChoice && factorChoice.options.length > 1 ? (
            <Field label={factorChoice.label}>
              {(control) => (
                <Select
                  {...control}
                  value={factorChoice.value}
                  disabled={disabled}
                  onChange={(event) => factorChoice.onChange(event.target.value)}
                  data-testid={id('factor')}
                >
                  {factorChoice.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ) : null}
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
                readOnly={disabled}
                data-testid={id('code')}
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

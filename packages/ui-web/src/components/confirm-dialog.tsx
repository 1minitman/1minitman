import { useId, useRef, useState, type ReactNode } from 'react';
import { Button } from './button';
import { Dialog } from './dialog';
import { Field, countCharacters } from './field';
import { TextArea, TextInput } from './input';

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Names the action and the target ("Ban Ifeoma (…5a07)?"). */
  title: string;
  /** States the consequence and whether it can be undone. */
  description: ReactNode;
  /** Fields the action needs besides the reason (a new end date), shown above it. */
  children?: ReactNode;
  /** Extra lines under the fields ("A second admin approves before the ban happens."). */
  note?: ReactNode;
  /** Destructive actions use the error-coloured button and put the first focus on Cancel. */
  destructive?: boolean;
  /**
   * A reason is asked for when the permission has `requires_reason`. The limits are the ones
   * the API enforces for that action, so the dialog and the server agree.
   */
  reason?: {
    label: string;
    /** "Required · shown in the audit log" */
    requirement: string;
    minLength: number;
    maxLength: number;
    /** Message when the reason is too short, from the catalogue. */
    tooShortMessage: string;
    /** Message when it is too long. */
    tooLongMessage: string;
  };
  /**
   * For an action that cannot be undone, the admin types the target (for example the member's
   * short id) before the confirm button works.
   */
  typedConfirmation?: {
    /** The label, including the text to type ("Type the short id 7b2e to confirm"). */
    label: string;
    /** The exact text expected. Compared after trimming, without regard to case. */
    expected: string;
    /** Why the button is off, shown until the text matches. */
    lockedHint: string;
  };
  labels: {
    /** The verb and target, never "OK" ("Ban member", "Send ban for approval"). */
    confirm: string;
    /** The safe way out ("Cancel", "Keep the member"). */
    cancel: string;
  };
  /** The write is in flight: the confirm button keeps its label and shows a spinner. */
  busy?: boolean;
  /** Called with the trimmed reason (empty when no reason is asked for). */
  onConfirm: (reason: string) => void;
}

/**
 * Confirmation before a sensitive or irreversible action (admin spec A01). The confirm
 * button stays enabled and checks on press, except for the typed confirmation, where it is
 * off and says why, because a mistyped target must never go through.
 */
export const ConfirmDialog = ({
  open,
  onOpenChange,
  title,
  description,
  note,
  children,
  destructive = false,
  reason,
  typedConfirmation,
  labels,
  busy = false,
  onConfirm,
}: ConfirmDialogProps) => {
  const [reasonText, setReasonText] = useState('');
  const [typed, setTyped] = useState('');
  const [reasonError, setReasonError] = useState<string>();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const lockedHintId = useId();

  // Each opening starts clean: a reason typed for one member never carries over to the next.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setReasonText('');
      setTyped('');
      setReasonError(undefined);
    }
  }

  const matches =
    typedConfirmation === undefined ||
    typed.trim().toLowerCase() === typedConfirmation.expected.trim().toLowerCase();

  const checkReason = (value: string) => {
    if (!reason) return undefined;
    const length = countCharacters(value.trim());
    if (length < reason.minLength) return reason.tooShortMessage;
    if (length > reason.maxLength) return reason.tooLongMessage;
    return undefined;
  };

  const confirm = () => {
    if (busy || !matches) return;
    const failure = checkReason(reasonText);
    if (failure) {
      setReasonError(failure);
      reasonRef.current?.focus();
      return;
    }
    onConfirm(reasonText.trim());
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      role="alertdialog"
      title={title}
      description={description}
      dismissOnOutsideClick={false}
      onOpenAutoFocus={
        destructive
          ? (event) => {
              event.preventDefault();
              cancelRef.current?.focus();
            }
          : undefined
      }
      footer={
        <>
          <Button ref={cancelRef} variant="secondary" onClick={() => onOpenChange(false)}>
            {labels.cancel}
          </Button>
          <Button
            variant={destructive ? 'destructive' : 'primary'}
            loading={busy}
            aria-disabled={!matches || undefined}
            aria-describedby={!matches ? lockedHintId : undefined}
            onClick={confirm}
          >
            {labels.confirm}
          </Button>
        </>
      }
    >
      {children}
      {reason ? (
        <Field
          label={reason.label}
          requirement={reason.requirement}
          required
          error={reasonError}
          counter={{ value: reasonText, max: reason.maxLength }}
        >
          {(control) => (
            <TextArea
              {...control}
              ref={reasonRef}
              rows={3}
              value={reasonText}
              onChange={(event) => {
                setReasonText(event.target.value);
                if (reasonError) setReasonError(checkReason(event.target.value));
              }}
              onBlur={() => {
                if (reasonText) setReasonError(checkReason(reasonText));
              }}
            />
          )}
        </Field>
      ) : null}
      {typedConfirmation ? (
        <Field
          label={typedConfirmation.label}
          hint={matches ? undefined : <span id={lockedHintId}>{typedConfirmation.lockedHint}</span>}
        >
          {(control) => (
            <TextInput
              {...control}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="font-code"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          )}
        </Field>
      ) : null}
      {note ? <p className="text-body-sm text-fg-2">{note}</p> : null}
    </Dialog>
  );
};

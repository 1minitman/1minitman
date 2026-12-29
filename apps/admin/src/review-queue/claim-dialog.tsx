import { Button, Dialog, Field, TextArea, useInvalidSubmit } from '@1minitman/ui-web';
import { useState } from 'react';
import { t, type MessageKey } from '../lib/i18n';

// The reason a claim or release carries (P-0788): the API requires one on every claim. A claim is
// a workflow action, not a decision, so the dialog offers suggested words the reviewer can keep or
// edit (coordinator, 21 Dec 2026); nothing is sent without text. Decisions never use this dialog.

export function ClaimReasonDialog({
  open,
  title,
  confirmLabel,
  suggestions,
  required = true,
  busy,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  confirmLabel: string;
  suggestions: readonly MessageKey[];
  /** A release may go without a reason; a claim may not. */
  required?: boolean;
  busy: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const trimmed = reason.trim();
  const ok = required ? trimmed.length >= 5 : trimmed.length === 0 || trimmed.length >= 5;
  // P-1079 (TRX-855): a refused confirm moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const confirm = () => {
    setShown(true);
    if (ok) onConfirm(trimmed);
    else focusInvalid();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) {
          setReason('');
          setShown(false);
          onClose();
        }
      }}
      title={title}
      closeLabel={t('admin.common.close')}
      data-testid="queue.claim-dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button loading={busy} onClick={confirm} data-testid="queue.claim-confirm">
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="mb-2 flex flex-wrap gap-2">
        {suggestions.map((key) => (
          <Button
            key={key}
            variant="secondary"
            size="compact"
            onClick={() => setReason(t(key))}
            data-testid="queue.claim-suggestion"
          >
            {t(key)}
          </Button>
        ))}
      </div>
      <Field
        label={t('admin.queue.claim_reason')}
        {...(required ? { required: true } : { requirement: t('admin.common.optional') })}
        hint={t('admin.queue.claim_reason_hint')}
        error={shown && !ok ? t('admin.queue.claim_reason_error') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            value={reason}
            maxLength={2000}
            rows={2}
            onChange={(event) => setReason(event.target.value)}
            data-testid="queue.claim-reason"
          />
        )}
      </Field>
    </Dialog>
  );
}

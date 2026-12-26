import { Button, Dialog, Field, TextArea, useInvalidSubmit } from '@1minitman/ui-web';
import { useState } from 'react';
import { NOTE_MAX, noteOk } from '../lib/billing-ops';
import { t, type MessageKey } from '../lib/i18n';
import { LIMITS } from '../lib/rbac';
import type { OpsAction } from './ops-queries';
import { opsActionLabel } from './ops-queries';

// A19's operations dialog (P-0911): every write carries the admin's reason, typed, never
// prefilled; "Mark explained" also its note, what was found (1 to 2,000 characters).

const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

export function OpsDialog({
  kind,
  explain,
  busy,
  onConfirm,
  onClose,
}: {
  kind: OpsAction['kind'];
  /** What the action does, said before it is confirmed. */
  explain: MessageKey;
  busy: boolean;
  onConfirm: (reason: string, note: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [shown, setShown] = useState(false);
  const needsNote = kind === 'explain';
  const ok = reasonOk(reason) && (!needsNote || noteOk(note));
  // P-1079 (TRX-855): a refused confirm moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t(opsActionLabel(kind))}
      description={t(explain)}
      closeLabel={t('admin.common.close')}
      data-testid="billing.ops_dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button
            loading={busy}
            data-testid="billing.ops_confirm"
            onClick={() => {
              setShown(true);
              if (ok) onConfirm(reason.trim(), note.trim());
              else focusInvalid();
            }}
          >
            {t(opsActionLabel(kind))}
          </Button>
        </>
      }
    >
      {needsNote ? (
        <div className="mb-3">
          <Field
            label={t('admin.billing.explain_note')}
            required
            counter={{ value: note, max: NOTE_MAX }}
            error={shown && !noteOk(note) ? t('admin.billing.explain_note_error') : undefined}
          >
            {(control) => (
              <TextArea
                {...control}
                rows={3}
                value={note}
                maxLength={NOTE_MAX}
                onChange={(event) => setNote(event.target.value)}
                data-testid="billing.ops_note"
              />
            )}
          </Field>
        </div>
      ) : null}
      <Field
        label={t('admin.billing.reason')}
        required
        hint={t('admin.billing.reason_hint')}
        error={shown && !reasonOk(reason) ? t('admin.billing.reason_error') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={2}
            value={reason}
            maxLength={LIMITS.reason.max}
            onChange={(event) => setReason(event.target.value)}
            data-testid="billing.ops_reason"
          />
        )}
      </Field>
    </Dialog>
  );
}

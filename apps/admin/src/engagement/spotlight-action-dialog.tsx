import { Button, Dialog, Field, TextArea, useInvalidSubmit } from '@1minitman/ui-web';
import { useState } from 'react';
import { reasonOk } from '../lib/groups';
import { t } from '../lib/i18n';
import type { SpotlightAction, SpotlightTurn } from '../lib/spotlight';
import { ACTION_LABEL } from './spotlight-actions';

// A24's reason dialog for a Spotlight turn (P-0894): the reason is typed, never prefilled.

export function SpotlightActionDialog({
  action,
  turn,
  busy,
  onConfirm,
  onClose,
}: {
  action: SpotlightAction;
  turn: SpotlightTurn;
  busy: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  // P-1079 (TRX-855): a refused confirm moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const confirm = () => {
    setShown(true);
    if (reasonOk(reason)) onConfirm(reason.trim());
    else focusInvalid();
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t(ACTION_LABEL[action])}
      description={t(`admin.spotlight.explain_${action}`, {
        name: turn.nickname ?? t('admin.spotlight.no_nickname'),
        n: turn.turn_no,
      })}
      closeLabel={t('admin.common.close')}
      data-testid="spotlight.dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button
            variant={action === 'cancel' ? 'destructive' : 'primary'}
            loading={busy}
            onClick={confirm}
            data-testid="spotlight.confirm"
          >
            {t(ACTION_LABEL[action])}
          </Button>
        </>
      }
    >
      <Field
        label={t('admin.spotlight.reason')}
        required
        hint={t('admin.spotlight.reason_hint')}
        error={shown && !reasonOk(reason) ? t('admin.spotlight.reason_error') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            value={reason}
            maxLength={2000}
            rows={3}
            onChange={(event) => setReason(event.target.value)}
            data-testid="spotlight.reason"
          />
        )}
      </Field>
    </Dialog>
  );
}

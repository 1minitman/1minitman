import {
  Button,
  Checkbox,
  Dialog,
  Field,
  TextArea,
  useGroupError,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useState } from 'react';
import { needsConfirmTick, reasonOk, type AdminGroupRow, type GroupAction } from '../lib/groups';
import { t } from '../lib/i18n';
import { ACTION_LABEL } from './group-actions';

// A18's reason dialog (P-0887): every action carries the admin's reason (TRX-369), typed, never
// prefilled. Removing a group is final, so it also asks for a tick (coordinator, 23 Dec 2026).

export function GroupActionDialog({
  action,
  item,
  busy,
  onConfirm,
  onClose,
}: {
  action: GroupAction;
  item: AdminGroupRow;
  busy: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [ticked, setTicked] = useState(false);
  const [shown, setShown] = useState(false);
  const tickNeeded = needsConfirmTick(action);
  const ok = reasonOk(reason) && (!tickNeeded || ticked);
  // P-1079 (TRX-855): a refused confirm moves focus to the first field to fix; the tick's error
  // is tied to the tick, so it is read there rather than announced on its own.
  const { focusInvalid } = useInvalidSubmit();
  const tickError = useGroupError(shown && !ticked ? 'missing' : undefined);
  const confirm = () => {
    setShown(true);
    if (ok) onConfirm(reason.trim());
    else focusInvalid();
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t(ACTION_LABEL[action])}
      description={t(`admin.groups.explain_${action.replace('-', '_')}` as never, {
        name: item.name,
      })}
      closeLabel={t('admin.common.close')}
      data-testid="groups.dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button
            variant={action === 'remove' ? 'destructive' : 'primary'}
            loading={busy}
            onClick={confirm}
            data-testid="groups.confirm"
          >
            {t(ACTION_LABEL[action])}
          </Button>
        </>
      }
    >
      <Field
        label={t('admin.groups.reason')}
        required
        hint={t('admin.groups.reason_hint')}
        error={shown && !reasonOk(reason) ? t('admin.groups.reason_error') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            value={reason}
            maxLength={2000}
            rows={3}
            onChange={(event) => setReason(event.target.value)}
            data-testid="groups.reason"
          />
        )}
      </Field>
      {tickNeeded ? (
        <div className="mt-3">
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            <Checkbox
              {...tickError.group}
              checked={ticked}
              onChange={(event) => setTicked(event.target.checked)}
              data-testid="groups.remove_tick"
            />
            {t('admin.groups.remove_confirm', { name: item.name })}
          </label>
          {shown && !ticked ? (
            <p
              id={tickError.errorId}
              className="mt-1 text-body-sm text-error"
              data-testid="groups.tick_error"
            >
              {t('admin.groups.remove_tick_error')}
            </p>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );
}

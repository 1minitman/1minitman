import {
  Button,
  Dialog,
  Field,
  Notice,
  Select,
  TextArea,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { REASON_MAX, reasonOk, type RejectReason } from '../lib/media-moderation';
import { keyText } from '../lib/sanctions';

// A13's decision dialog (P-0891): the admin's own reason (5 to 2000 characters, kept in the audit
// log, never shown to the member) and, to reject or remove, the reason code the member is told
// (rule 17), picked from the API's catalogue. Nothing is sent until both are there.

export const rejectReasonLabel = (reason: RejectReason) => keyText(reason.label_key) ?? reason.code;

export function MediaDecisionDialog({
  open,
  title,
  confirmLabel,
  reasons,
  reasonsLoading = false,
  busy,
  children,
  notice,
  onConfirm,
  onClose,
  testId,
  refused,
  onEdit,
}: {
  open: boolean;
  title: string;
  confirmLabel: string;
  /** The codes to pick from; leave out when the decision takes none. */
  reasons?: readonly RejectReason[];
  reasonsLoading?: boolean;
  busy: boolean;
  /** Fields of the decision's own, above the reason (a face decision). */
  children?: ReactNode;
  /** A refusal the reviewer must read before trying again. */
  notice?: ReactNode;
  onConfirm: (reason: string, code: string | undefined) => void;
  onClose: () => void;
  testId: string;
  /** P-1021 (C2): what the API refused of the reason or the code (422), until it is changed. */
  refused?: { reason?: string; code?: string };
  /** Called when the reason or the code changes, so a refusal of it can be put away. */
  onEdit?: () => void;
}) {
  const [reason, setReason] = useState('');
  const [code, setCode] = useState('');
  const [shown, setShown] = useState(false);
  const needsCode = reasons !== undefined;
  const codeOk = !needsCode || code !== '';
  const ok = reasonOk(reason) && codeOk;
  const reset = () => {
    setReason('');
    setCode('');
    setShown(false);
  };
  // P-1079 (TRX-855): a refused confirm moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const confirm = () => {
    setShown(true);
    if (ok) onConfirm(reason.trim(), needsCode ? code : undefined);
    else focusInvalid();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) {
          reset();
          onClose();
        }
      }}
      title={title}
      closeLabel={t('admin.common.close')}
      data-testid={testId}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              reset();
              onClose();
            }}
          >
            {t('admin.common.cancel')}
          </Button>
          <Button loading={busy} onClick={confirm} data-testid={`${testId}.confirm`}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {notice ? <div data-testid={`${testId}.notice`}>{notice}</div> : null}
        {children}
        {needsCode ? (
          reasonsLoading ? (
            <p className="text-body-sm text-fg-2">{t('admin.media.reasons_loading')}</p>
          ) : reasons.length === 0 ? (
            <Notice tone="warning" title={t('admin.media.no_reasons')} />
          ) : (
            <Field
              label={t('admin.media.reason_code')}
              required
              hint={t('admin.media.reason_code_hint')}
              error={shown && !codeOk ? t('admin.media.reason_code_error') : refused?.code}
            >
              {(control) => (
                <Select
                  {...control}
                  value={code}
                  onChange={(event) => {
                    onEdit?.();
                    setCode(event.target.value);
                  }}
                  data-testid={`${testId}.code`}
                >
                  <option value="">{t('admin.media.reason_code_pick')}</option>
                  {reasons.map((item) => (
                    <option key={item.code} value={item.code}>
                      {rejectReasonLabel(item)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )
        ) : null}
        <Field
          label={t('admin.media.reason')}
          required
          hint={t('admin.media.reason_hint')}
          error={shown && !reasonOk(reason) ? t('admin.media.reason_error') : refused?.reason}
        >
          {(control) => (
            <TextArea
              {...control}
              value={reason}
              maxLength={REASON_MAX}
              rows={3}
              onChange={(event) => {
                onEdit?.();
                setReason(event.target.value);
              }}
              data-testid={`${testId}.reason`}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}

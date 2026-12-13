import { Button, Dialog, Field, Notice, TextArea } from '@1minitman/ui-web';
import { Download } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { isStepUpCancelled } from '../auth/step-up';
import { api } from '../lib/api';
import { exportReasonError } from '../lib/audit-export';
import { t, type MessageKey } from '../lib/i18n';
import { MATRIX_MODULE, matrixExportBody } from '../lib/matrix-export';
import { call } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { ExportOutcome, refusalText, useMadeExport, useStartExport } from './export-job';

// A05 "Export CSV" (MOD-01-ADM-followup-matrix-export, board A05e, GAP-MOD01-42). The dialog
// asks for a reason and sends `POST /matrix/exports` after "Confirm it's you" (rule 40); the
// file is built as an export job and offered for Download as the audit export's is
// (`export-job.tsx`). Shown only to an admin holding `audit.export`.

/** "Export CSV" and its dialog: the reason, then what became of the export. */
export function MatrixExportButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)} data-testid="matrix.export">
        <Download aria-hidden focusable={false} className="size-4" />
        {t('admin.matrix.export_open')}
      </Button>
      {open ? <MatrixExportDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function MatrixExportDialog({ onClose }: { onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<MessageKey>();
  const start = useStartExport({
    module: MATRIX_MODULE,
    action: t('admin.matrix.export_action'),
    send: (body: ReturnType<typeof matrixExportBody>, header) =>
      call(api.POST('/admin/v1/matrix/exports', { params: { header }, body })),
  });
  const made = useMadeExport(MATRIX_MODULE, start.data);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = exportReasonError(reason);
    setError(found);
    if (found) return;
    start.mutate(matrixExportBody(reason));
  };
  const failure = start.isError && !isStepUpCancelled(start.error) ? start.error : undefined;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('admin.matrix.export_title')}
      closeLabel={t('admin.common.close')}
      data-testid="matrix.export-dialog"
      footer={
        made ? (
          <Button variant="secondary" onClick={onClose} data-testid="matrix.export-close">
            {t('admin.common.close')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('admin.common.cancel')}
            </Button>
            <Button
              type="submit"
              form="matrix-export-form"
              disabled={start.isPending}
              data-testid="matrix.export-start"
            >
              {t('admin.audit_export.start')}
            </Button>
          </>
        )
      }
    >
      {made ? (
        <ExportOutcome
          item={made}
          module={MATRIX_MODULE}
          testId="matrix.export"
          failedBody="admin.matrix.export_failed_body"
        />
      ) : (
        <form id="matrix-export-form" noValidate onSubmit={submit} className="grid gap-4">
          <p className="text-body-sm text-fg-2">{t('admin.matrix.export_body')}</p>
          <Field
            id="matrix-export-reason"
            label={t('admin.audit_export.reason')}
            requirement={t('admin.audit_export.required')}
            required
            counter={{ value: reason, max: LIMITS.reason.max }}
            {...(error ? { error: t(error) } : {})}
          >
            {(control) => (
              <TextArea
                {...control}
                rows={3}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                data-testid="matrix.export-reason"
              />
            )}
          </Field>
          <p className="text-body-sm text-fg-2">{t('admin.audit_export.recorded')}</p>
          {failure ? (
            <div data-testid="matrix.export-refusal">
              <Notice tone="error" title={refusalText(failure)} />
            </div>
          ) : null}
        </form>
      )}
    </Dialog>
  );
}

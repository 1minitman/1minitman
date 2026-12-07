import {
  ApprovalNotice,
  Button,
  ConfirmDialog,
  Notice,
  StepUpDialog,
  useToast,
} from '@1minitman/ui-web';
import { useState } from 'react';
import { t } from '../lib/i18n';
import { stepUpLabels } from '../lib/labels';
import { SAMPLE_APPROVAL_ID } from './fixtures';
import { GallerySection, Specimen } from './section';

type Open = 'confirm' | 'ban' | 'erase' | 'step-up' | undefined;
// Sample limits and target; real ones come from the API.
const REASON = { min: 10, max: 500 };
const ERASE_ID = '7b2e';

export const DialogsSection = () => {
  const toast = useToast();
  const [open, setOpen] = useState<Open>();
  const [approvalSent, setApprovalSent] = useState(false);
  const close = (next: boolean) => !next && setOpen(undefined);
  const labels = (confirm: string) => ({ confirm, cancel: t('admin.common.cancel') });

  return (
    <GallerySection id="dialogs" screen="A-A01d-Dialogs" title={t('admin.design.dialogs_feedback')}>
      <Specimen title={t('admin.design.dialogs_feedback')}>
        <div className="flex flex-wrap gap-3">
          <Button
            variant="secondary"
            data-testid="design.dialog.confirm.open"
            onClick={() => setOpen('confirm')}
          >
            {t('admin.design.open_confirm')}
          </Button>
          <Button
            variant="secondary"
            data-testid="design.dialog.ban.open"
            onClick={() => setOpen('ban')}
          >
            {t('admin.design.open_destructive')}
          </Button>
          <Button
            variant="secondary"
            data-testid="design.dialog.erase.open"
            onClick={() => setOpen('erase')}
          >
            {t('admin.design.open_typed')}
          </Button>
          <Button
            variant="secondary"
            data-testid="design.dialog.step-up.open"
            onClick={() => setOpen('step-up')}
          >
            {t('admin.design.open_step_up')}
          </Button>
        </div>
        {approvalSent ? (
          <ApprovalNotice
            className="mt-4"
            title={t('admin.approval.sent')}
            idLabel={t('admin.approval.id')}
            approvalId={SAMPLE_APPROVAL_ID}
            expires={t('admin.approval.expires_in_hours', { hours: 72 })}
            action={
              <Button variant="ghost" size="compact">
                {t('admin.approval.view_request')}
              </Button>
            }
          />
        ) : null}
      </Specimen>

      <Specimen title={t('admin.common.notifications')}>
        <div className="flex flex-wrap gap-3">
          <Button
            variant="secondary"
            data-testid="design.toast.success"
            onClick={() => toast.show({ message: t('admin.design.toast_success_message') })}
          >
            {t('admin.design.toast_success')}
          </Button>
          <Button
            variant="secondary"
            data-testid="design.toast.undo"
            onClick={() =>
              toast.show({
                message: t('admin.design.toast_undo_message'),
                undo: {
                  label: t('admin.design.undo'),
                  onUndo: () => toast.show({ message: t('admin.design.toast_undone') }),
                },
              })
            }
          >
            {t('admin.design.toast_undo')}
          </Button>
          <Button
            variant="secondary"
            data-testid="design.toast.error"
            onClick={() =>
              toast.show({ tone: 'error', message: t('admin.design.toast_error_message') })
            }
          >
            {t('admin.design.toast_error')}
          </Button>
        </div>
      </Specimen>

      {/* Static notices: the live "alert" role is for messages that appear, shown above by the toasts. */}
      <Specimen title={t('admin.design.notices')}>
        <div className="grid gap-3 md:grid-cols-2">
          <Notice tone="info" title={t('admin.design.notice_info')} />
          <Notice tone="success" title={t('admin.design.notice_success')} />
          <Notice tone="warning" title={t('admin.design.notice_warning')}>
            {t('admin.design.notice_warning_body')}
          </Notice>
          <Notice tone="neutral" title={t('admin.design.empty_body')} />
        </div>
      </Specimen>

      <ConfirmDialog
        open={open === 'confirm'}
        onOpenChange={close}
        title={t('admin.design.confirm_title')}
        description={t('admin.design.confirm_body')}
        labels={labels(t('admin.design.confirm_action'))}
        onConfirm={() => {
          setOpen(undefined);
          toast.show({ message: t('admin.design.toast_success_message') });
        }}
      />
      <ConfirmDialog
        open={open === 'ban'}
        onOpenChange={close}
        destructive
        title={t('admin.design.ban_title')}
        description={t('admin.design.ban_body')}
        labels={labels(t('admin.design.ban_action'))}
        reason={{
          label: t('admin.design.reason'),
          requirement: t('admin.design.reason_requirement'),
          minLength: REASON.min,
          maxLength: REASON.max,
          tooShortMessage: t('admin.design.reason_too_short', { min: REASON.min }),
          tooLongMessage: t('admin.design.reason_too_long', { max: REASON.max }),
        }}
        onConfirm={() => {
          setOpen(undefined);
          setApprovalSent(true);
        }}
      />
      <ConfirmDialog
        open={open === 'erase'}
        onOpenChange={close}
        destructive
        title={t('admin.design.erase_title')}
        description={t('admin.design.erase_body')}
        labels={labels(t('admin.design.erase_action'))}
        typedConfirmation={{
          label: t('admin.design.erase_typed_label', { id: ERASE_ID }),
          expected: ERASE_ID,
          lockedHint: t('admin.design.erase_locked'),
        }}
        onConfirm={() => setOpen(undefined)}
      />
      <StepUpDialog
        open={open === 'step-up'}
        onOpenChange={close}
        title={t('admin.step_up.title')}
        description={t('admin.design.step_up_body')}
        passkeyAvailable
        codeAvailable
        labels={stepUpLabels()}
        onUsePasskey={() => setOpen(undefined)}
        onSubmitCode={() => setOpen(undefined)}
      />
    </GallerySection>
  );
};

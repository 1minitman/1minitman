import { Button, Dialog, Field, TextArea, useInvalidSubmit } from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { REASON_MAX, reasonOk } from '../lib/legal-holds';
import { eraseNowBody } from '../lib/privacy-deletions';
import { problemMessage, type ApiProblem } from '../lib/problem';
import { shortId } from '../lib/rbac';
import { useEraseNow } from './deletion-queries';
import { ApproverField } from './legal-hold-dialogs';

// "Erase now" (P-1445, TRX-1220; [ADM A36], rule 20; coordinator, 1 Jan 2027): two steps. First
// the reason (5–2,000 characters) and, for an admin who may list admins, an optional approver;
// then a confirm step that names the member by id and says the erasure cannot be undone. Sending
// is an approval request: nothing changes until a second admin approves it.

/** The API's refusal in words: a hold, onboarding or an erased account is `illegal_state`. */
const refusalOf = (problem: ApiProblem | undefined) => {
  if (!problem) return { reason: undefined, general: undefined };
  if (problem.errors.some((error) => error.path === 'reason')) {
    return { reason: t('admin.deletions.erase_reason_error'), general: undefined };
  }
  return {
    reason: undefined,
    general:
      problem.reason === 'illegal_state'
        ? t('admin.deletions.erase_refused_state')
        : problemMessage(problem),
  };
};

export function EraseNowDialog({
  userId,
  onClose,
  onSent,
}: {
  userId: string;
  onClose: () => void;
  onSent: (request: SentRequest) => void;
}) {
  const erase = useEraseNow();
  const [step, setStep] = useState<'reason' | 'confirm'>('reason');
  const [reason, setReason] = useState('');
  const [approverId, setApproverId] = useState('');
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<ApiProblem>();
  const { focusInvalid } = useInvalidSubmit();
  const refused = refusalOf(problem);
  const reasonError =
    shown && !reasonOk(reason) ? t('admin.deletions.erase_reason_error') : refused.reason;

  const next = () => {
    setShown(true);
    if (!reasonOk(reason)) {
      focusInvalid();
      return;
    }
    setStep('confirm');
  };
  const send = () => {
    setProblem(undefined);
    void erase
      .send(t('admin.deletions.erase_now'), userId, eraseNowBody(reason, approverId || undefined))
      .then((outcome) => {
        if (outcome.kind === 'sent') onSent(outcome.request);
        else if (outcome.kind === 'refused') {
          setProblem(outcome.problem);
          // A refused reason is fixed on the first step.
          if (refusalOf(outcome.problem).reason) setStep('reason');
        }
      });
  };

  const confirming = step === 'confirm';
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !erase.busy) onClose();
      }}
      title={
        confirming
          ? t('admin.deletions.erase_confirm_title', { member: shortId(userId) })
          : t('admin.deletions.erase_title')
      }
      description={t('admin.legal_holds.approval_note')}
      closeLabel={t('admin.common.close')}
      data-testid="erase.dialog"
      footer={
        confirming ? (
          <>
            <Button
              variant="secondary"
              disabled={erase.busy}
              onClick={() => setStep('reason')}
              data-testid="erase.back"
            >
              {t('admin.deletions.erase_back')}
            </Button>
            <Button
              variant="destructive"
              loading={erase.busy}
              onClick={send}
              data-testid="erase.send"
            >
              {t('admin.deletions.erase_send')}
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              {t('admin.common.cancel')}
            </Button>
            <Button onClick={next} data-testid="erase.continue">
              {t('admin.deletions.erase_continue')}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {confirming ? (
          <>
            <p className="text-body-sm" data-testid="erase.member">
              {t('admin.deletions.erase_member')}{' '}
              <Link
                to="/members/$memberId"
                params={{ memberId: userId }}
                className="font-mono font-bold break-all underline"
              >
                {userId}
              </Link>
            </p>
            <p className="text-body-sm font-bold" data-testid="erase.irreversible">
              {t('admin.deletions.erase_confirm_body')}
            </p>
          </>
        ) : (
          <>
            <p className="text-body-sm">{t('admin.deletions.erase_explain')}</p>
            <Field
              id="erase-reason"
              label={t('admin.deletions.erase_reason')}
              required
              hint={t('admin.deletions.erase_reason_hint')}
              counter={{ value: reason, max: REASON_MAX }}
              {...(reasonError ? { error: reasonError } : {})}
            >
              {(control) => (
                <TextArea
                  {...control}
                  rows={3}
                  value={reason}
                  maxLength={REASON_MAX}
                  onChange={(event) => {
                    setProblem(undefined);
                    setReason(event.target.value);
                  }}
                  data-testid="erase.reason"
                />
              )}
            </Field>
            <ApproverField
              id="erase-approver"
              value={approverId}
              onChange={setApproverId}
              testId="erase.approver"
            />
          </>
        )}
        {refused.general ? (
          <p role="alert" className="text-body-sm text-error" data-testid="erase.refused">
            {refused.general}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

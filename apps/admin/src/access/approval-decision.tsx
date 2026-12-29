import {
  Button,
  ConfirmDialog,
  Field,
  Notice,
  TextArea,
  useToast,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import {
  NOTE,
  actionLabel,
  approveBody,
  decisionView,
  noteError,
  type ApprovalDetail,
} from '../lib/approvals';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey, type ActionKey, type IdempotencyHeader } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import { adminName } from '../lib/rbac';
import { useHolds } from './rbac-queries';

// Deciding a request (MOD-01-ADM-04b, admin spec A06, boards A06b to A06d). Approve (an optional
// note) and Reject (a note of 5–2,000 characters) ask "Confirm it's you" first, on any screen
// size; Cancel is the requester's, while the request waits. Each decision keeps its
// idempotency key while its last try got no answer or asked for a fresh check, so a double
// click or a retry runs once. Approving a failed request tries the change again.

type Verb = 'approve' | 'reject' | 'cancel';

const STEP_UP: Record<Exclude<Verb, 'cancel'>, MessageKey> = {
  approve: 'admin.step_up.action_approve_request',
  reject: 'admin.step_up.action_reject_request',
};

const send = (id: string, verb: Verb, note: string, header: IdempotencyHeader) => {
  const path = { approval_id: id };
  switch (verb) {
    case 'approve':
      return call(
        api.POST('/admin/v1/approvals/{approval_id}/approve', {
          params: { path, header },
          body: approveBody(note),
        }),
      );
    case 'reject':
      return call(
        api.POST('/admin/v1/approvals/{approval_id}/reject', {
          params: { path, header },
          body: { note: note.trim() },
        }),
      );
    case 'cancel':
      return call(
        api.POST('/admin/v1/approvals/{approval_id}/cancel', { params: { path, header } }),
      );
  }
};

const DONE: Record<string, MessageKey> = {
  executed: 'admin.approvals.done_executed',
  failed: 'admin.approvals.done_failed',
  rejected: 'admin.approvals.done_rejected',
  cancelled: 'admin.approvals.done_cancelled',
};

export const useApprovalDecision = (approvalId: string) => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [keys] = useState(() => new Map<Verb, ActionKey>());
  return useMutation({
    mutationFn: ({ verb, note }: { verb: Verb; note: string }) => {
      const key = keys.get(verb) ?? createActionKey();
      keys.set(verb, key);
      const body = { verb, note: note.trim() };
      const work = () => key.run(body, (header) => send(approvalId, verb, note, header));
      return verb === 'cancel' ? work() : stepUp.run(work, t(STEP_UP[verb]));
    },
    onSuccess: (answer) => {
      const done = DONE[answer.status];
      if (done) {
        toast.show({
          ...(answer.status === 'failed' ? { tone: 'error' as const } : {}),
          message: t(done),
        });
      }
    },
    // A refusal or a provider failure can change the request too (`failed`), so read it again.
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['approvals'] }),
        queryClient.invalidateQueries({ queryKey: ['rbac'] }),
      ]),
  });
};

/** "Your decision": what the signed-in admin may do with this request, and doing it. */
export const DecisionPanel = ({
  approval,
  names,
}: {
  approval: ApprovalDetail;
  names: ReadonlyMap<string, string>;
}) => {
  const { me } = useHolds();
  const view = decisionView(approval, me?.admin.id);
  const decision = useApprovalDecision(approval.id);
  const [note, setNote] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [tried, setTried] = useState(false);
  // P-1079 (TRX-855): a refused send moves focus to the note, which says what to fix.
  const { focusInvalid } = useInvalidSubmit();
  const [confirm, setConfirm] = useState<'approve' | 'cancel'>();
  if (view.kind === 'closed') return null;

  const requester = adminName(approval.requested_by, names);
  const action = actionLabel(approval.action);
  const verb = rejecting ? 'reject' : 'approve';
  const error = tried ? noteError(verb, note) : undefined;
  const failure =
    decision.isError && !isStepUpCancelled(decision.error)
      ? problemMessage(problemOf(decision.error))
      : undefined;
  const run = (chosen: Verb) => {
    if (decision.isPending) return;
    decision.mutate(
      { verb: chosen, note },
      {
        onSuccess: () => {
          setConfirm(undefined);
          setRejecting(false);
          setTried(false);
          setNote('');
        },
        onError: () => setConfirm(undefined),
      },
    );
  };

  return (
    <section
      aria-labelledby="approval-decision"
      className="mb-6 rounded-md border border-border-strong p-4"
      data-testid="approval.decision"
    >
      <h2 id="approval-decision" className="mb-3 text-heading-sm font-bold">
        {t('admin.approvals.decision_title')}
      </h2>
      {failure ? (
        <div className="mb-3" data-testid="approval.refusal">
          <Notice tone="error" title={failure} />
        </div>
      ) : null}
      {view.kind === 'own' ? (
        view.canCancel ? (
          <Button
            variant="secondary"
            onClick={() => setConfirm('cancel')}
            data-testid="approval.cancel"
          >
            {t('admin.approvals.cancel_request')}
          </Button>
        ) : null
      ) : view.kind === 'other' || view.kind === 'missing' || view.kind === 'refused' ? (
        <>
          <p id="approval-why" className="mb-3 text-body-sm" data-testid="approval.why">
            {view.kind === 'other'
              ? t('admin.approvals.decides_other', { admin: adminName(view.approverId, names) })
              : view.kind === 'missing'
                ? t('admin.approvals.decides_missing', { permission: view.permission })
                : t(view.why)}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button aria-disabled aria-describedby="approval-why" data-testid="approval.approve">
              {t('admin.approvals.approve')}
            </Button>
            <Button
              variant="secondary"
              aria-disabled
              aria-describedby="approval-why"
              data-testid="approval.reject"
            >
              {t('admin.approvals.reject')}
            </Button>
          </div>
        </>
      ) : (
        <>
          {view.kind === 'decide' ? (
            <Field
              id="approval-note"
              label={t('admin.approvals.note_label')}
              requirement={t(
                rejecting ? 'admin.approvals.note_needed' : 'admin.approvals.note_optional',
              )}
              required={rejecting}
              {...(error ? { error: t(error) } : {})}
              counter={{ value: note, max: NOTE.max }}
            >
              {(control) => (
                <TextArea
                  {...control}
                  rows={3}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  data-testid="approval.note-input"
                />
              )}
            </Field>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {view.kind === 'retry' ? (
              <Button
                onClick={() => setConfirm('approve')}
                loading={decision.isPending}
                data-testid="approval.retry"
              >
                {t('admin.approvals.retry')}
              </Button>
            ) : rejecting ? (
              <>
                <Button
                  variant="destructive"
                  loading={decision.isPending}
                  onClick={() => {
                    setTried(true);
                    if (!noteError('reject', note)) run('reject');
                    else focusInvalid();
                  }}
                  data-testid="approval.reject-send"
                >
                  {t('admin.approvals.reject_send')}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setRejecting(false);
                    setTried(false);
                  }}
                  data-testid="approval.reject-back"
                >
                  {t('admin.common.cancel')}
                </Button>
              </>
            ) : (
              <>
                <Button
                  onClick={() => {
                    setTried(true);
                    if (!noteError('approve', note)) setConfirm('approve');
                    else focusInvalid();
                  }}
                  loading={decision.isPending}
                  data-testid="approval.approve"
                >
                  {t('admin.approvals.approve')}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setRejecting(true);
                    setTried(false);
                  }}
                  data-testid="approval.reject"
                >
                  {t('admin.approvals.reject')}
                </Button>
              </>
            )}
          </div>
          <p className="mt-2 text-caption text-fg-2">
            {view.kind === 'retry'
              ? t('admin.approvals.retry_hint')
              : rejecting
                ? t('admin.approvals.reject_hint', { admin: requester })
                : t('admin.approvals.approve_hint')}
          </p>
        </>
      )}
      <ConfirmDialog
        open={confirm === 'approve'}
        onOpenChange={(open) => !open && setConfirm(undefined)}
        title={t(
          view.kind === 'retry' ? 'admin.approvals.retry_title' : 'admin.approvals.confirm_title',
          { action },
        )}
        description={t(
          view.kind === 'retry' ? 'admin.approvals.retry_body' : 'admin.approvals.confirm_body',
          { admin: requester },
        )}
        note={
          <>
            {note.trim() ? (
              <span className="block">
                {t('admin.approvals.confirm_note', { note: note.trim() })}
              </span>
            ) : null}
            <span className="block">{t('admin.approvals.confirm_next')}</span>
          </>
        }
        labels={{
          confirm: t(view.kind === 'retry' ? 'admin.approvals.retry' : 'admin.approvals.approve'),
          cancel: t('admin.common.cancel'),
        }}
        busy={decision.isPending}
        onConfirm={() => run('approve')}
      />
      <ConfirmDialog
        open={confirm === 'cancel'}
        onOpenChange={(open) => !open && setConfirm(undefined)}
        title={t('admin.approvals.cancel_title')}
        description={t('admin.approvals.cancel_body')}
        destructive
        labels={{
          confirm: t('admin.approvals.cancel_confirm'),
          cancel: t('admin.approvals.cancel_keep'),
        }}
        busy={decision.isPending}
        onConfirm={() => run('cancel')}
      />
    </section>
  );
};

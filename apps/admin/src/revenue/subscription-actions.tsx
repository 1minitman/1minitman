import {
  Button,
  Dialog,
  Field,
  Notice,
  Select,
  TextArea,
  useToast,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import type { AdminSubscription } from '../lib/billing';
import {
  downgradeTargets,
  subscriptionActions,
  type AdminPlan,
  type SubscriptionAction,
} from '../lib/billing-actions';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import {
  ApiError,
  anyFieldError,
  call,
  fieldErrorsOf,
  problemMessage,
  problemOf,
} from '../lib/problem';
import { LIMITS } from '../lib/rbac';

// A19's actions on a web subscription (MOD-10-ADM-01, P-0912; TRX-687): cancel at the period end,
// resume, pause, unpause and a downgrade at the period end, each with the admin's reason and an
// Idempotency-Key, through step-up (`billing.subscriptions`, P-0875). The API hands each to
// `billing.sync` and answers 202, so the page says it is sent, not done, and reads again; a 409
// says why. The member is not told yet: no notice is written for these (GAP-MOD10-103), and the
// dialog says so to staff.

export const plansQuery = () =>
  queryOptions({
    queryKey: ['revenue', 'plans'],
    queryFn: () => call(api.GET('/admin/v1/plans')),
    retry: false,
    staleTime: 300_000,
  });

const LABEL: Record<SubscriptionAction, MessageKey> = {
  cancel: 'admin.billing.sub_cancel',
  resume: 'admin.billing.sub_resume',
  pause: 'admin.billing.sub_pause',
  unpause: 'admin.billing.sub_unpause',
  change: 'admin.billing.sub_change',
};
const EXPLAIN: Record<SubscriptionAction, MessageKey> = {
  cancel: 'admin.billing.sub_cancel_explain',
  resume: 'admin.billing.sub_resume_explain',
  pause: 'admin.billing.sub_pause_explain',
  unpause: 'admin.billing.sub_unpause_explain',
  change: 'admin.billing.sub_change_explain',
};

// P-1021 (X8): the dialog's fields the API may refuse (422 `validation`), with their names.
type DialogField = 'reason' | 'plan';
type Refused = Partial<Record<DialogField, string>>;
const FIELD_LABEL: Record<DialogField, MessageKey> = {
  reason: 'admin.billing.reason',
  plan: 'admin.billing.sub_change_to',
};
const SERVER_FIELDS = { reason: 'reason', plan: 'plan' } as const;

const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

const useSubscriptionAction = (subscriptionId: string) => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<Refused>({});
  const key = useActionKey();

  const run = async (action: SubscriptionAction, reason: string, plan?: string) => {
    setBusy(true);
    setRefused({});
    try {
      await stepUp.run(
        () =>
          key.run({ action, subscriptionId, reason, plan }, (header) => {
            const params = { path: { id: subscriptionId }, header };
            switch (action) {
              case 'cancel':
                return call(
                  api.POST('/admin/v1/billing/subscriptions/{id}/cancel', {
                    params,
                    body: { reason },
                  } as never),
                );
              case 'resume':
                return call(
                  api.POST('/admin/v1/billing/subscriptions/{id}/resume', {
                    params,
                    body: { reason },
                  } as never),
                );
              case 'pause':
                return call(
                  api.POST('/admin/v1/billing/subscriptions/{id}/pause', {
                    params,
                    body: { reason },
                  } as never),
                );
              case 'unpause':
                return call(
                  api.POST('/admin/v1/billing/subscriptions/{id}/unpause', {
                    params,
                    body: { reason },
                  } as never),
                );
              case 'change':
                return call(
                  api.POST('/admin/v1/billing/subscriptions/{id}/change', {
                    params,
                    body: { reason, plan },
                  } as never),
                );
            }
          }),
        t(LABEL[action]),
      );
      toast.show({ tone: 'success', message: t('admin.billing.sub_sent') });
      return 'done' as const;
    } catch (error) {
      if (isStepUpCancelled(error)) return 'cancelled' as const;
      // P-1014: no answer came back, so the action may have run. It stays open: the dialog keeps
      // what was typed, and the next press sends the same body with the same key (one run). Only
      // an `ApiError` keeps its key (`lib/idempotency.ts`), so only it is said to run once.
      if (error instanceof ApiError && error.problem.status === 0) {
        toast.show({ tone: 'error', message: t('admin.billing.no_answer') });
        return 'unanswered' as const;
      }
      const problem = problemOf(error);
      // P-1021 (X8): a refused reason or plan is said under it; the dialog stays open with both.
      const fields = fieldErrorsOf<DialogField>(problem, SERVER_FIELDS, (field) =>
        t(FIELD_LABEL[field]),
      );
      if (anyFieldError(fields)) {
        setRefused(fields);
        return 'invalid' as const;
      }
      toast.show({ tone: 'error', message: problemMessage(problem) });
      return 'refused' as const;
    } finally {
      await queryClient.invalidateQueries({
        queryKey: ['revenue', 'subscription', subscriptionId],
      });
      setBusy(false);
    }
  };

  return { run, busy, refused, clearRefused: () => setRefused({}) };
};

function ActionDialog({
  action,
  targets,
  busy,
  refused,
  onEdit,
  onConfirm,
  onClose,
}: {
  action: SubscriptionAction;
  targets: AdminPlan[];
  busy: boolean;
  /** P-1021 (X8): the fields the API refused, until one is changed. */
  refused: Refused;
  onEdit: () => void;
  onConfirm: (reason: string, plan?: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [plan, setPlan] = useState(targets[0]?.code ?? '');
  const [shown, setShown] = useState(false);
  const ok = reasonOk(reason) && (action !== 'change' || plan !== '');
  // P-1079 (TRX-855): a refused confirm moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t(LABEL[action])}
      description={t(EXPLAIN[action])}
      closeLabel={t('admin.common.close')}
      data-testid="billing.sub_dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button
            loading={busy}
            data-testid="billing.sub_confirm"
            onClick={() => {
              setShown(true);
              if (ok) onConfirm(reason.trim(), action === 'change' ? plan : undefined);
              else focusInvalid();
            }}
          >
            {t(LABEL[action])}
          </Button>
        </>
      }
    >
      <div className="mb-3" data-testid="billing.sub_not_told">
        <Notice tone="warning" title={t('admin.billing.sub_not_told')} />
      </div>
      {action === 'change' ? (
        <div className="mb-3">
          <Field label={t('admin.billing.sub_change_to')} required error={refused.plan}>
            {(control) => (
              <Select
                {...control}
                value={plan}
                onChange={(event) => {
                  onEdit();
                  setPlan(event.target.value);
                }}
                data-testid="billing.sub_plan"
              >
                {targets.map((target) => (
                  <option key={target.code} value={target.code}>
                    {t(`admin.billing.plan_${target.code}` as MessageKey)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
      ) : null}
      <Field
        label={t('admin.billing.reason')}
        required
        hint={t('admin.billing.reason_hint')}
        error={shown && !reasonOk(reason) ? t('admin.billing.reason_error') : refused.reason}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={2}
            value={reason}
            maxLength={LIMITS.reason.max}
            onChange={(event) => {
              onEdit();
              setReason(event.target.value);
            }}
            data-testid="billing.sub_reason"
          />
        )}
      </Field>
    </Dialog>
  );
}

/** The web plan's actions under its details; nothing for a store-billed plan or without the right. */
export function SubscriptionActions({ subscription }: { subscription: AdminSubscription }) {
  const { holds } = useHolds();
  const allowed = holds('billing.subscriptions') && subscription.provider === 'flutterwave';
  const plans = useQuery({ ...plansQuery(), enabled: allowed });
  const { run, busy, refused, clearRefused } = useSubscriptionAction(subscription.id);
  const [open, setOpen] = useState<SubscriptionAction | null>(null);
  if (!allowed) return null;
  const actions = subscriptionActions(subscription, plans.data?.items, new Date());
  if (actions.length === 0) return null;
  const targets = downgradeTargets(subscription.plan, plans.data?.items ?? []);
  return (
    <section className="mt-4" aria-labelledby="billing-actions" data-testid="billing.sub_actions">
      <h2 id="billing-actions" className="mb-2 text-heading-sm">
        {t('admin.billing.sub_actions')}
      </h2>
      <div className="flex flex-wrap gap-2">
        {actions.map((action) => (
          <Button
            key={action}
            variant={action === 'cancel' || action === 'pause' ? 'destructive' : 'secondary'}
            data-testid={`billing.sub_${action}`}
            onClick={() => setOpen(action)}
          >
            {t(LABEL[action])}
          </Button>
        ))}
      </div>
      {open ? (
        <ActionDialog
          action={open}
          targets={targets}
          busy={busy}
          refused={refused}
          onEdit={clearRefused}
          onClose={() => {
            clearRefused();
            setOpen(null);
          }}
          onConfirm={(reason, plan) => {
            void run(open, reason, plan).then((outcome) => {
              if (outcome === 'done' || outcome === 'refused') setOpen(null);
            });
          }}
        />
      ) : null}
    </section>
  );
}

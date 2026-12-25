import { useToast } from '@1minitman/ui-web';
import { queryOptions, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { webhookQuery, type WebhookSearch } from '../lib/billing-ops';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { ApiError, call, problemMessage, problemOf } from '../lib/problem';

// A19's operations reads and writes (MOD-10-ADM-01, P-0911): drift (billing.read) and its re-sync
// and a webhook's replay (billing.webhooks_replay), reconciliation runs (billing.read) and "Mark
// explained" (billing.reconcile). Each write carries the admin's reason and an Idempotency-Key,
// through step-up when the API asks; a refusal says why and the page reads again.

export const driftQuery = () =>
  queryOptions({
    queryKey: ['revenue', 'drift'],
    queryFn: () => call(api.GET('/admin/v1/billing/drift')),
    retry: false,
  });

export const webhookListQuery = (search: WebhookSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['revenue', 'webhooks', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/billing/webhooks', {
          params: { query: webhookQuery(search, cursor) as never },
        }),
      ),
    retry: false,
  });

export const webhookQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['revenue', 'webhook', id],
    queryFn: () => call(api.GET('/admin/v1/billing/webhooks/{id}', { params: { path: { id } } })),
    retry: false,
  });

export const reconciliationListQuery = (cursor?: string) =>
  queryOptions({
    queryKey: ['revenue', 'reconciliation', cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/billing/reconciliation', {
          params: { query: { limit: 50, ...(cursor ? { cursor } : {}) } as never },
        }),
      ),
    retry: false,
  });

export const reconciliationRunQuery = (id: string) =>
  queryOptions({
    queryKey: ['revenue', 'reconciliation-run', id],
    queryFn: () =>
      call(api.GET('/admin/v1/billing/reconciliation/{id}', { params: { path: { id } } })),
    retry: false,
  });

export type OpsAction =
  | { kind: 'resync'; userId: string }
  | { kind: 'replay'; webhookId: string }
  | { kind: 'explain'; itemId: string; note: string };

const LABEL: Record<OpsAction['kind'], MessageKey> = {
  resync: 'admin.billing.resync',
  replay: 'admin.billing.replay',
  explain: 'admin.billing.explain',
};
const DONE: Record<OpsAction['kind'], MessageKey> = {
  resync: 'admin.billing.done_resync',
  replay: 'admin.billing.done_replay',
  explain: 'admin.billing.done_explain',
};

export const opsActionLabel = (kind: OpsAction['kind']) => LABEL[kind];

export const useOpsActions = () => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const key = useActionKey();

  const run = async (action: OpsAction, reason: string) => {
    setBusy(true);
    try {
      await stepUp.run(
        () =>
          key.run({ ...action, reason }, (header) => {
            if (action.kind === 'resync') {
              return call(
                api.POST('/admin/v1/billing/drift/{user_id}/resync', {
                  params: { path: { user_id: action.userId }, header },
                  body: { reason },
                } as never),
              );
            }
            if (action.kind === 'replay') {
              return call(
                api.POST('/admin/v1/billing/webhooks/{id}/replay', {
                  params: { path: { id: action.webhookId }, header },
                  body: { reason },
                } as never),
              );
            }
            return call(
              api.POST('/admin/v1/billing/reconciliation/items/{id}/explain', {
                params: { path: { id: action.itemId }, header },
                body: { reason, note: action.note },
              } as never),
            );
          }),
        t(LABEL[action.kind]),
      );
      await queryClient.invalidateQueries({ queryKey: ['revenue'] });
      toast.show({ tone: 'success', message: t(DONE[action.kind]) });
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
      toast.show({ tone: 'error', message: problemMessage(problem) });
      await queryClient.invalidateQueries({ queryKey: ['revenue'] });
      return 'refused' as const;
    } finally {
      setBusy(false);
    }
  };

  return { run, busy };
};

import { useToast } from '@1minitman/ui-web';
import { queryOptions, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { ApiError, call, problemMessage, problemOf } from '../lib/problem';
import type { DisputeSearch, RefundReason, RefundSearch } from '../lib/refunds';

// A20's reads and writes (MOD-10-ADM-02, P-0890): refunds and disputes (`billing.read`), a refund
// request (`billing.refund`, sent for approval: rule 14), and a dispute's evidence build, decline
// and acceptance (`billing.disputes`). Each write carries the admin's reason and an
// Idempotency-Key, through step-up when the API asks; a refusal says why and the page reads again.

export const refundListQuery = (search: RefundSearch) =>
  queryOptions({
    queryKey: ['revenue', 'refunds', search],
    queryFn: () =>
      call(api.GET('/admin/v1/billing/refunds', { params: { query: search as never } })),
    retry: false,
  });

export const refundQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['revenue', 'refund', id],
    queryFn: () => call(api.GET('/admin/v1/billing/refunds/{id}', { params: { path: { id } } })),
    retry: false,
  });

export const disputeListQuery = (search: DisputeSearch) =>
  queryOptions({
    queryKey: ['revenue', 'disputes', search],
    queryFn: () =>
      call(api.GET('/admin/v1/billing/disputes', { params: { query: search as never } })),
    retry: false,
  });

export const disputeQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['revenue', 'dispute', id],
    queryFn: () => call(api.GET('/admin/v1/billing/disputes/{id}', { params: { path: { id } } })),
    retry: false,
  });

export interface RefundRequest {
  transaction_id: string;
  amount_usd_cents: number;
  refund_reason: RefundReason;
  access_action: 'keep_until_period_end' | 'revoke_now' | 'not_applicable';
  reason: string;
}

/** Asks for a refund; the API sends it for a second admin's approval (202). */
export const useRequestRefund = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const key = useActionKey();
  const [busy, setBusy] = useState(false);
  const run = async (body: RefundRequest) => {
    setBusy(true);
    try {
      return await stepUp.run(
        () =>
          key.run(body, (header) =>
            call(api.POST('/admin/v1/billing/refunds', { params: { header }, body })),
          ),
        t('admin.billing.refund_action'),
      );
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['revenue'] });
      setBusy(false);
    }
  };
  return { run, busy };
};

export type DisputeAction =
  | { kind: 'build'; reason: string }
  | { kind: 'decline'; reason: string; comment: string; sections: string[] }
  | { kind: 'accept'; reason: string };

const DONE: Record<DisputeAction['kind'], MessageKey> = {
  build: 'admin.billing.dispute_built',
  decline: 'admin.billing.dispute_declined',
  accept: 'admin.billing.dispute_accepted',
};
const ACTION: Record<DisputeAction['kind'], MessageKey> = {
  build: 'admin.billing.dispute_build',
  decline: 'admin.billing.dispute_decline',
  accept: 'admin.billing.dispute_accept',
};

/** Builds a dispute's evidence, or declines or accepts it, then reads it again. */
export const useDisputeAction = (id: string) => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const key = useActionKey();
  const run = async (action: DisputeAction) => {
    setBusy(true);
    try {
      await stepUp.run(
        () =>
          key.run(action, (header) => {
            const params = { path: { id }, header };
            if (action.kind === 'build') {
              return call(
                api.POST('/admin/v1/billing/disputes/{id}/evidence-pack', {
                  params,
                  body: { reason: action.reason },
                } as never),
              );
            }
            if (action.kind === 'decline') {
              return call(
                api.POST('/admin/v1/billing/disputes/{id}/submit', {
                  params,
                  body: {
                    comment: action.comment,
                    reason: action.reason,
                    sections: action.sections,
                  },
                } as never),
              );
            }
            return call(
              api.POST('/admin/v1/billing/disputes/{id}/accept', {
                params,
                body: { reason: action.reason },
              } as never),
            );
          }),
        t(ACTION[action.kind]),
      );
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
      toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
      return 'refused' as const;
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['revenue'] });
      setBusy(false);
    }
  };
  return { run, busy };
};

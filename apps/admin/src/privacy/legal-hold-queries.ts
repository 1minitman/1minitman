import { keepPreviousData, queryOptions, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { useActionKey } from '../lib/idempotency';
import { call, problemOf, type ApiProblem } from '../lib/problem';
import type { LegalHold } from '../lib/legal-holds';

// A36's legal holds reads and requests (MOD-16-ADM-02, P-1376). The reads need
// `privacy.legal_holds`; placing, releasing and a new review date are approval requests (202), each
// with its own `Idempotency-Key` (kept for a retry of the same send) and step-up when the API asks.

export const HOLDS_PAGE_SIZE = 25;

export interface HoldsPage {
  items: LegalHold[];
  next_cursor: string | null;
  prev_cursor: string | null;
  has_more: boolean;
}

export const holdsQuery = (query: Record<string, string>) =>
  queryOptions({
    queryKey: ['privacy', 'legal-holds', 'list', query],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/legal-holds', {
          params: { query: { limit: HOLDS_PAGE_SIZE, ...query } },
        } as never),
      )) as HoldsPage,
    retry: false,
    placeholderData: keepPreviousData,
  });

export const holdQuery = (id: string) =>
  queryOptions({
    queryKey: ['privacy', 'legal-holds', 'one', id],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/legal-holds/{id}', { params: { path: { id } } } as never),
      )) as LegalHold,
    retry: false,
  });

export type HoldSendOutcome =
  | { kind: 'sent'; request: SentRequest }
  | { kind: 'refused'; problem: ApiProblem }
  | { kind: 'cancelled' };

/**
 * Sends one request. A refusal comes back for the dialog to show (by field when the API names
 * one); a step-up the admin cancels changes nothing. The key is the dialog's own, so sending again
 * after a lost answer cannot place a second hold.
 */
export const useHoldRequests = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const key = useActionKey();

  const send = async (
    label: string,
    body: Record<string, unknown>,
    request: (header: Record<string, string>) => Promise<unknown>,
  ): Promise<HoldSendOutcome> => {
    setBusy(true);
    try {
      const accepted = (await stepUp.run(() => key.run(body, request), label)) as SentRequest;
      await queryClient.invalidateQueries({ queryKey: ['privacy', 'legal-holds'] });
      return { kind: 'sent', request: accepted };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      return { kind: 'refused', problem: problemOf(error) };
    } finally {
      setBusy(false);
    }
  };

  const place = (label: string, body: Record<string, unknown>) =>
    send(label, body, (header) =>
      call(api.POST('/admin/v1/privacy/legal-holds', { params: { header }, body } as never)),
    );

  const release = (label: string, id: string, body: Record<string, unknown>) =>
    send(label, body, (header) =>
      call(
        api.PATCH('/admin/v1/privacy/legal-holds/{id}', {
          params: { path: { id }, header },
          body,
        } as never),
      ),
    );

  const reviewDate = (label: string, id: string, body: Record<string, unknown>) =>
    send(label, body, (header) =>
      call(
        api.POST('/admin/v1/privacy/legal-holds/{id}/review-date', {
          params: { path: { id }, header },
          body,
        } as never),
      ),
    );

  return { place, release, reviewDate, busy };
};

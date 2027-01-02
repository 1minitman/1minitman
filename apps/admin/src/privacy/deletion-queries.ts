import { keepPreviousData, queryOptions, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { useActionKey } from '../lib/idempotency';
import type { AdminDeletion } from '../lib/privacy-deletions';
import { call, problemOf, type ApiProblem } from '../lib/problem';

// A36's Deletions read (P-1418, TRX-1193): `GET /admin/v1/privacy/deletions`, `privacy.requests`;
// and "Erase now" (P-1445, TRX-1220).

export const DELETIONS_PAGE_SIZE = 25;

export interface DeletionsPage {
  items: AdminDeletion[];
  next_cursor: string | null;
  prev_cursor: string | null;
  has_more: boolean;
}

export const deletionsQuery = (query: Record<string, string>) =>
  queryOptions({
    queryKey: ['privacy', 'deletions', 'list', query],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/deletions', {
          params: { query: { limit: DELETIONS_PAGE_SIZE, ...query } },
        } as never),
      )) as DeletionsPage,
    retry: false,
    placeholderData: keepPreviousData,
  });

export type EraseOutcome =
  | { kind: 'sent'; request: SentRequest }
  | { kind: 'refused'; problem: ApiProblem }
  | { kind: 'cancelled' };

/**
 * "Erase now" (P-1445, TRX-1220): `POST /admin/v1/privacy/deletions/{user_id}/erase-now`, an
 * approval request (202) with its own `Idempotency-Key` (kept for a retry of the same send) and
 * step-up when the API asks (`users.erase` needs a fresh one).
 */
export const useEraseNow = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const key = useActionKey();

  const send = async (
    label: string,
    userId: string,
    body: Record<string, unknown>,
  ): Promise<EraseOutcome> => {
    setBusy(true);
    try {
      const accepted = (await stepUp.run(
        () =>
          key.run(body, (header) =>
            call(
              api.POST('/admin/v1/privacy/deletions/{user_id}/erase-now', {
                params: { path: { user_id: userId }, header },
                body,
              } as never),
            ),
          ),
        label,
      )) as SentRequest;
      await queryClient.invalidateQueries({ queryKey: ['privacy', 'deletions'] });
      return { kind: 'sent', request: accepted };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      return { kind: 'refused', problem: problemOf(error) };
    } finally {
      setBusy(false);
    }
  };

  return { send, busy };
};

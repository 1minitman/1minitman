import { queryOptions, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { useActionKey } from '../lib/idempotency';
import type { PrivacyRequest } from '../lib/privacy-requests';
import { call, problemOf, type ApiProblem } from '../lib/problem';

// The request page's reads and writes (P-1452, TRX-1227): `privacy.requests`. Each write has its
// own `Idempotency-Key` (kept for a retry of the same send) and asks for a step-up when the API
// does. The address reveal takes no key: a value is never kept for a replay (GAP-MOD16-55).
// P-1458 adds Start export and Rectify birth date (an approval request, 202).

export interface Evidence {
  id: string;
  mime_type: string;
  bytes: number;
  status: 'quarantine' | 'processing' | 'active' | 'rejected' | 'deleted';
  listed: boolean;
  created_at: string;
  deleted_at: string | null;
}

export const requestQuery = (id: string) =>
  queryOptions({
    queryKey: ['privacy', 'requests', 'one', id],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/requests/{id}', { params: { path: { id } } } as never),
      )) as PrivacyRequest,
    retry: false,
  });

export const evidenceQuery = (id: string) =>
  queryOptions({
    queryKey: ['privacy', 'requests', 'evidence', id],
    queryFn: async () =>
      (
        (await call(
          api.GET('/admin/v1/privacy/requests/{id}/evidence', {
            params: { path: { id } },
          } as never),
        )) as { items: Evidence[] }
      ).items,
    retry: false,
  });

export type WriteOutcome<T> =
  { kind: 'done'; value: T } | { kind: 'refused'; problem: ApiProblem } | { kind: 'cancelled' };

export type RequestAction = 'work' | 'complete' | 'reject' | 'withdraw';

const PATHS: Record<Exclude<RequestAction, 'work'>, string> = {
  complete: '/admin/v1/privacy/requests/{id}/complete',
  reject: '/admin/v1/privacy/requests/{id}/reject',
  withdraw: '/admin/v1/privacy/requests/{id}/withdraw',
};

/** One request's writes. A success refreshes the request, the register and the exports. */
export const useRequestWrites = (id: string) => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const key = useActionKey();
  const [busy, setBusy] = useState(false);

  const run = async <T>(label: string, send: () => Promise<unknown>): Promise<WriteOutcome<T>> => {
    setBusy(true);
    try {
      const value = (await stepUp.run(send, label)) as T;
      await queryClient.invalidateQueries({ queryKey: ['privacy'] });
      return { kind: 'done', value };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      return { kind: 'refused', problem: problemOf(error) };
    } finally {
      setBusy(false);
    }
  };

  const write = (action: RequestAction, label: string, body: Record<string, unknown>) =>
    run<PrivacyRequest>(label, () =>
      key.run(body, (header) =>
        action === 'work'
          ? call(
              api.PATCH('/admin/v1/privacy/requests/{id}', {
                params: { path: { id }, header },
                body,
              } as never),
            )
          : call(
              api.POST(
                PATHS[action] as '/admin/v1/privacy/requests/{id}/complete',
                {
                  params: { path: { id }, header },
                  body,
                } as never,
              ),
            ),
      ),
    );

  const reveal = (label: string, reason: string) =>
    run<{ contact_email: string | null; reveal_until: string }>(label, () =>
      call(
        api.POST('/admin/v1/privacy/requests/{id}/reveal', {
          params: { path: { id } },
          body: { reason },
        } as never),
      ),
    );

  const viewEvidence = (label: string, evidenceId: string, reason: string) =>
    run<{ url: string; expires_at: string }>(label, () =>
      call(
        api.POST('/admin/v1/privacy/requests/{id}/evidence/{evidenceId}/view', {
          params: { path: { id, evidenceId } },
          body: { reason },
        } as never),
      ),
    );

  // P-1458 (TRX-1233).
  const startExport = (label: string, reason: string) =>
    run<{ status: string }>(label, () =>
      key.run({ reason }, (header) =>
        call(
          api.POST('/admin/v1/privacy/requests/{id}/export', {
            params: { path: { id }, header },
            body: { reason },
          } as never),
        ),
      ),
    );

  const rectify = (label: string, body: Record<string, unknown>) =>
    run<{ approval_id: string; expires_at: string }>(label, () =>
      key.run(body, (header) =>
        call(
          api.POST('/admin/v1/privacy/requests/{id}/rectify-birth-date', {
            params: { path: { id }, header },
            body,
          } as never),
        ),
      ),
    );

  return { write, reveal, viewEvidence, startExport, rectify, busy };
};

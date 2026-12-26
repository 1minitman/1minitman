import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import type { JobRunRequest } from '../lib/jobs';
import { call, problemMessage, type ApiProblem } from '../lib/problem';
import { collectPages } from '../lib/rbac';
import type { VendorKey } from '../lib/vendors';
import { createKeyedActions } from './config-queries';
import { usePendingRequests } from './network-queries';

// The A31h vendors, A31i webhooks and A31j jobs reads and writes (MOD-02-ADM-02b). A secret
// rotation is a request a second admin approves (202, GAP-MOD02-25); running or retrying a job is
// a request the worker carries out (202). Each write is behind "Confirm it's you" when the API
// asks for it, with one idempotency key per action until it succeeds.

/** Where the API files vendor changes in approvals (`platform-executors.ts`). */
export const VENDOR_TARGET = 'vendor_settings';

// ---- Vendors ---------------------------------------------------------------------------------

/** Every vendor card (14), in the API's order. */
export const vendorsQuery = queryOptions({
  queryKey: ['vendors', 'list'],
  queryFn: () =>
    collectPages((cursor) =>
      call(
        api.GET('/admin/v1/config/vendors', {
          params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
        }),
      ),
    ),
  retry: false,
});

export const useVendorRequests = () => usePendingRequests(VENDOR_TARGET);

export const useVendorRotate = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: (write: { vendor: VendorKey; reason: string }): Promise<SentRequest> =>
      stepUp.run(
        () =>
          keyFor(write.vendor).run(write, (header) =>
            call(
              api.POST('/admin/v1/config/vendors/{vendor}/rotate-secret', {
                params: { path: { vendor: write.vendor }, header },
                body: { reason: write.reason },
              }),
            ),
          ),
        t('admin.step_up.action_rotate_secret'),
      ),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['vendors'] }),
        queryClient.invalidateQueries({ queryKey: ['platform-requests', VENDOR_TARGET] }),
      ]),
  });
};

// ---- Webhooks --------------------------------------------------------------------------------

export const webhookHealthQuery = queryOptions({
  queryKey: ['webhooks', 'health'],
  queryFn: () => call(api.GET('/admin/v1/config/webhooks/health')),
  retry: false,
});

// ---- Jobs ------------------------------------------------------------------------------------

/** The whole job catalogue (two dozen), A to Z on the page. */
export const jobsQuery = queryOptions({
  queryKey: ['jobs', 'list'],
  queryFn: () =>
    collectPages((cursor) =>
      call(
        api.GET('/admin/v1/jobs', {
          params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
        }),
      ),
    ),
  retry: false,
});

export type JobAction =
  { kind: 'run'; name: string } | { kind: 'retry'; name: string; runId: string };

/**
 * The sentence for a refused run or retry (P-1021, C3), as the API's job request refuses it
 * (`platform-admin-repository.ts` `requestRun`): a job whose runs take parameters is run by asking
 * an engineer (422 `validation`, cause `params_required`); a job turned off, one that never runs
 * on demand, or a run not retried here is 409 `illegal_state`.
 */
export const jobRefusal = (problem: ApiProblem, kind: JobAction['kind']): string => {
  if (problem.reason === 'duplicate') return t('admin.jobs.refused_duplicate');
  if (problem.reason === 'validation' && problem.cause === 'params_required') {
    return t('admin.jobs.refused_params');
  }
  if (problem.reason === 'illegal_state') {
    return t(kind === 'run' ? 'admin.jobs.refused_state_run' : 'admin.jobs.refused_state_retry');
  }
  return problemMessage(problem);
};

export const useJobAction = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: ({
      action,
      reason,
    }: {
      action: JobAction;
      reason: string;
    }): Promise<JobRunRequest> =>
      stepUp.run(
        async () => {
          const answer = await keyFor(
            action.kind === 'run' ? `run:${action.name}` : `retry:${action.runId}`,
          ).run({ action, reason }, (header) =>
            action.kind === 'run'
              ? call(
                  api.POST('/admin/v1/jobs/{name}/run', {
                    params: { path: { name: action.name }, header },
                    body: { reason },
                  }),
                )
              : call(
                  api.POST('/admin/v1/jobs/runs/{id}/retry', {
                    params: { path: { id: action.runId }, header },
                    body: { reason },
                  }),
                ),
          );
          // 202 always carries the filed request; an empty body is the API breaking its contract.
          if (answer === null) throw new Error('job request answered without a body');
          return answer;
        },
        t(
          action.kind === 'run' ? 'admin.step_up.action_run_job' : 'admin.step_up.action_retry_job',
        ),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['jobs'] }),
  });
};

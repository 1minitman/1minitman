import { queryOptions, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import type { MatrixBody } from '../lib/entitlements';
import type { PriceCreateBody } from '../lib/plans';
import { trialQuery, type TrialSearch } from '../lib/trials';
import { call } from '../lib/problem';

// A21's reads and writes (MOD-10-ADM-03, P-1209): the plans and the price versions
// (`billing.read`), a new version and a close (`plans.manage`), each sent for a second holder's
// approval (202) with the admin's reason and an Idempotency-Key, through step-up when the API
// asks. P-1225 (TRX-999): the entitlement matrix, and a change to it (`plans.manage`, 202 as above).
// The plans list is `plansQuery` (subscription-actions.tsx), shared with A19's downgrade.

export const pricesQuery = (history: boolean) =>
  queryOptions({
    queryKey: ['revenue', 'prices', { history }],
    queryFn: () =>
      call(
        api.GET('/admin/v1/prices', { params: { query: { history: history ? 'true' : 'false' } } }),
      ),
    retry: false,
  });

/** Asks for a new price version; the API sends it for approval (202). */
export const useCreatePrice = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const key = useActionKey();
  const [busy, setBusy] = useState(false);
  const run = async (body: PriceCreateBody): Promise<SentRequest> => {
    setBusy(true);
    try {
      return await stepUp.run(
        () =>
          key.run(body, (header) =>
            call(api.POST('/admin/v1/prices', { params: { header }, body })),
          ),
        t('admin.plans.step_up_create'),
      );
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['revenue', 'prices'] });
      setBusy(false);
    }
  };
  return { run, busy };
};

/** Asks to close an open price version; the API sends it for approval (202). */
export const useClosePrice = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const key = useActionKey();
  const [busy, setBusy] = useState(false);
  const run = async (id: string, reason: string): Promise<SentRequest> => {
    setBusy(true);
    try {
      return await stepUp.run(
        () =>
          key.run({ id, reason }, (header) =>
            call(
              api.POST('/admin/v1/prices/{id}/close', {
                params: { path: { id }, header },
                body: { reason },
              }),
            ),
          ),
        t('admin.plans.step_up_close'),
      );
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['revenue', 'prices'] });
      setBusy(false);
    }
  };
  return { run, busy };
};

export const entitlementMatrixQuery = queryOptions({
  queryKey: ['revenue', 'entitlement-matrix'],
  queryFn: () => call(api.GET('/admin/v1/entitlements/matrix')),
  retry: false,
});

/** Asks to change matrix cells in one request; the API sends it for approval (202). */
export const useMatrixUpdate = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const key = useActionKey();
  const [busy, setBusy] = useState(false);
  const run = async (body: MatrixBody): Promise<SentRequest> => {
    setBusy(true);
    try {
      return await stepUp.run(
        () =>
          key.run(body, (header) =>
            call(api.PUT('/admin/v1/entitlements/matrix', { params: { header }, body })),
          ),
        t('admin.plans.step_up_matrix'),
      );
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['revenue', 'entitlement-matrix'] });
      setBusy(false);
    }
  };
  return { run, busy };
};

/** P-1226 (TRX-1000): one page of the app's trials, newest first (`billing.read`). */
export const trialListQuery = (search: TrialSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['revenue', 'trials', search, cursor ?? null],
    queryFn: () =>
      call(api.GET('/admin/v1/trials', { params: { query: trialQuery(search, cursor) as never } })),
    retry: false,
  });

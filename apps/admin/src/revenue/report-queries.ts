import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { call } from '../lib/problem';

// A23's reads (MOD-10-ADM-04, P-0889): the daily revenue rows for a range (`analytics.read`),
// the imported payouts (`billing.read`) and A22's offers list (`offers.read`).

/** The export module names the API files A23's and A19's exports under. */
export const REVENUE_EXPORT_MODULE = 'A23';
export const LEDGER_EXPORT_MODULE = 'A19';

export const revenueQuery = (from: string, to: string, sandbox: boolean) =>
  queryOptions({
    queryKey: ['revenue', 'report', from, to, sandbox],
    queryFn: () =>
      call(
        api.GET('/admin/v1/reports/revenue', {
          params: { query: { from, to, ...(sandbox ? { include_sandbox: 'true' } : {}) } },
        }),
      ),
    retry: false,
    staleTime: 60_000,
  });

export const payoutsQuery = () =>
  queryOptions({
    queryKey: ['revenue', 'payouts'],
    queryFn: () =>
      call(api.GET('/admin/v1/billing/payouts', { params: { query: { limit: 50 } as never } })),
    retry: false,
  });

export const offersQuery = () =>
  queryOptions({
    queryKey: ['revenue', 'offers'],
    queryFn: () => call(api.GET('/admin/v1/offers')),
    retry: false,
  });

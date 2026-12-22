import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { caseQuery, type CaseSearch } from '../lib/case-queue';
import { call } from '../lib/problem';

// A14's reads (MOD-09-ADM-01a, P-0788). No admin realtime yet (as GAP-MOD14-61): the queue reads
// again every 30 seconds, never while the tab is hidden, and at once when it comes back.

export const CASE_QUEUE_POLL_MS = 30_000;

export const caseQueueQuery = (search: CaseSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['safety', 'cases', search, cursor ?? null],
    queryFn: () =>
      call(api.GET('/admin/v1/cases', { params: { query: caseQuery(search, cursor) as never } })),
    refetchInterval: CASE_QUEUE_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

export const caseQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['safety', 'case', id],
    queryFn: () => call(api.GET('/admin/v1/cases/{id}', { params: { path: { id } } })),
    retry: false,
  });

/** The reasons a decision may give, each with the decisions it allows (P-0807, `cases.claim`). */
export const caseReasonsQuery = () =>
  queryOptions({
    queryKey: ['safety', 'case-reasons'],
    queryFn: () => call(api.GET('/admin/v1/cases/reasons', {})),
    staleTime: 5 * 60_000,
    retry: false,
  });

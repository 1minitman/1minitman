import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { caseQuery, type CaseSearch } from '../lib/case-queue';
import { call } from '../lib/problem';
import { REVIEW_POLL_MS, reviewPollMs } from '../lib/review-refresh';

// A14's reads (MOD-09-ADM-01a, P-0788). The admin stream's case events read the queue and an open
// case again at once (P-1247, `safety/review-live.ts`), new cases included (P-1248). The queue's
// timer is a 120-second safety poll while the stream is live, 30 seconds otherwise; never while the
// tab is hidden, and at once when it comes back.

export const CASE_QUEUE_POLL_MS = REVIEW_POLL_MS.down;

export const caseQueueQuery = (search: CaseSearch, cursor?: string, live = false) =>
  queryOptions({
    queryKey: ['safety', 'cases', search, cursor ?? null],
    queryFn: () =>
      call(api.GET('/admin/v1/cases', { params: { query: caseQuery(search, cursor) as never } })),
    refetchInterval: reviewPollMs(live),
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

/**
 * P-1200 (GAP-MOD09-89): the ladder's suggestion per reason for this case's member, read when
 * the panel opens and again when it comes back into view (a decision elsewhere moves it on).
 */
export const caseLadderQuery = (id: string) =>
  queryOptions({
    queryKey: ['safety', 'case', id, 'ladder'],
    queryFn: () => call(api.GET('/admin/v1/cases/{id}/ladder', { params: { path: { id } } })),
    refetchOnWindowFocus: true,
    retry: false,
  });

/** The active safety macros for one case kind, for the decide panel's picker (P-0790). */
export const caseMacrosQuery = (kind: string) =>
  queryOptions({
    queryKey: ['safety', 'macros', 'picker', kind],
    queryFn: () =>
      call(
        api.GET('/admin/v1/macros', {
          params: { query: { case_kind: kind, active: 'true' } as never },
        }),
      ),
    staleTime: 60_000,
    retry: false,
  });

/** Every safety macro, or those active or not, for the macros page (P-0790). */
export const safetyMacrosQuery = (active: boolean | undefined) =>
  queryOptions({
    queryKey: ['safety', 'macros', 'page', active ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/macros', {
          params: { query: (active === undefined ? {} : { active: String(active) }) as never },
        }),
      ),
    retry: false,
  });

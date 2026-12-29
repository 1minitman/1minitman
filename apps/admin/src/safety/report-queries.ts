import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { call } from '../lib/problem';
import { reportQuery, type ReportSearch } from '../lib/reports';
import { REVIEW_POLL_MS, reviewPollMs } from '../lib/review-refresh';

// A14's report reads (MOD-09-ADM-02, P-0791). The list reads again at once on a report case's
// stream event (P-1247), a new report's included (P-1248), with a 120-second safety poll while the
// stream is live for the admin (`reviewLiveFor`), 30 seconds otherwise. Frozen evidence is never
// read here: it opens only through `POST /reports/{id}/evidence`, held by the viewer and never
// cached (rule 17).

export const REPORT_LIST_POLL_MS = REVIEW_POLL_MS.down;

export const reportListQuery = (search: ReportSearch, cursor?: string, live = false) =>
  queryOptions({
    queryKey: ['safety', 'reports', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/reports', {
          params: { query: reportQuery(search, cursor) as never },
        }),
      ),
    refetchInterval: reviewPollMs(live),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

export const reportQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['safety', 'report', id],
    queryFn: () => call(api.GET('/admin/v1/reports/{id}', { params: { path: { id } } })),
    retry: false,
  });

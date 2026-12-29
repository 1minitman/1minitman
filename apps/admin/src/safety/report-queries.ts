import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { call } from '../lib/problem';
import { reportQuery, type ReportSearch } from '../lib/reports';

// A14's report reads (MOD-09-ADM-02, P-0791). Like the case queue, the list reads again every 30
// seconds while shown, and at once on a report case's stream event (P-1247). Frozen evidence is never read here: it opens
// only through `POST /reports/{id}/evidence`, held by the viewer and never cached (rule 17).

export const REPORT_LIST_POLL_MS = 30_000;

export const reportListQuery = (search: ReportSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['safety', 'reports', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/reports', {
          params: { query: reportQuery(search, cursor) as never },
        }),
      ),
    refetchInterval: REPORT_LIST_POLL_MS,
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

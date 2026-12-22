import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { appealQuery, type AppealSearch } from '../lib/appeals';
import { call } from '../lib/problem';

// A16's appeal reads (MOD-09-ADM-03, P-0793). Like the case queue, no admin realtime yet: the
// list reads again every 30 seconds while shown. An appeal's screenshots are never read here: they
// open only through `POST /appeals/{id}/evidence`, held by the viewer and never cached.

export const APPEAL_LIST_POLL_MS = 30_000;

export const appealListQuery = (search: AppealSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['safety', 'appeals', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/appeals', { params: { query: appealQuery(search, cursor) as never } }),
      ),
    refetchInterval: APPEAL_LIST_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

export const appealQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['safety', 'appeal', id],
    queryFn: () => call(api.GET('/admin/v1/appeals/{id}', { params: { path: { id } } })),
    retry: false,
  });

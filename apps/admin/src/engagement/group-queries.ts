import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { groupQuery, type GroupSearch } from '../lib/groups';
import { call } from '../lib/problem';

// A18's group list (MOD-12-ADM-01, P-0887): one keyset page of the admin's scope. No admin
// realtime yet, so it reads again every 30 seconds while shown, as the case queue does.

export const GROUP_LIST_POLL_MS = 30_000;

export const groupListQuery = (search: GroupSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['engagement', 'groups', search, cursor ?? null],
    queryFn: () =>
      call(api.GET('/admin/v1/groups', { params: { query: groupQuery(search, cursor) as never } })),
    refetchInterval: GROUP_LIST_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

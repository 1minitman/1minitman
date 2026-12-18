import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { directoryQuery, type MemberSearch } from '../lib/members';
import { call } from '../lib/problem';

// The A09 read (MOD-05-ADM-01, P-0688): one page of the member directory. An identifier search
// is audited by the API (`member.search.identifier`, the query masked); the console writes
// nothing for it.

export const memberDirectoryQuery = (search: MemberSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['members', 'directory', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/members', {
          params: { query: directoryQuery(search, cursor) as never },
        }),
      ),
    retry: false,
  });

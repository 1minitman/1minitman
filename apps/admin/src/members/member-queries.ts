import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { directoryRequest, type MemberSearch } from '../lib/members';
import { call } from '../lib/problem';

// The A09 read (MOD-05-ADM-01, P-0688): one page of the member directory. An identifier search
// is a POST with the email or phone in the body (P-0694, GAP-MOD05-18), audited by the API
// (`member.search.identifier`, the query masked); the console writes nothing for it.

export const memberDirectoryQuery = (search: MemberSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['members', 'directory', search, cursor ?? null],
    queryFn: () => {
      // GAP-MOD05-18: a contact search is sent in a POST body, never in a URL.
      const request = directoryRequest(search, cursor);
      return request.method === 'POST'
        ? call(
            api.POST('/admin/v1/members/search', {
              params: { query: request.query as never },
              body: request.body,
            }),
          )
        : call(api.GET('/admin/v1/members', { params: { query: request.query as never } }));
    },
    retry: false,
  });

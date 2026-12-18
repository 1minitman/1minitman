import type { Member360Tab } from '@1minitman/contracts';
import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { call } from '../lib/problem';

// The A10 reads (MOD-05-ADM-02, P-0689). Opening a member writes `member.view` server-side and
// some tabs write `member.tab.view`; the console writes no audit row. These answers are masked:
// a revealed value never goes through a query (see `revealValue`).

export const member360Query = (memberId: string) =>
  queryOptions({
    queryKey: ['members', '360', memberId],
    queryFn: () => call(api.GET('/admin/v1/members/{id}', { params: { path: { id: memberId } } })),
    retry: false,
  });

/** One tab, read when it is first opened; one section's next page with `section` and `cursor`. */
export const member360TabQuery = (
  memberId: string,
  tab: Member360Tab,
  page?: { section: string; cursor: string },
) =>
  queryOptions({
    queryKey: ['members', '360', memberId, tab, page ?? null],
    queryFn: () =>
      call(
        api.GET(`/admin/v1/members/{id}/${tab}` as '/admin/v1/members/{id}/profile', {
          params: { path: { id: memberId }, query: (page ?? {}) as never },
        }),
      ) as Promise<{ tab: string; sections: Record<string, unknown> }>,
    retry: false,
  });

/** What the A11 dialogs offer for this member (P-0695): reasons with `allowed_actions`, durations. */
export const sanctionOptionsQuery = (memberId: string) =>
  queryOptions({
    queryKey: ['members', '360', memberId, 'sanction-options'],
    queryFn: () =>
      call(
        api.GET('/admin/v1/members/{id}/sanction-options', { params: { path: { id: memberId } } }),
      ),
    retry: false,
  });

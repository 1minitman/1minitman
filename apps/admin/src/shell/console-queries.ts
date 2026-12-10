import {
  infiniteQueryOptions,
  queryOptions,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { api } from '../lib/api';
import { APPROVALS_CHIP_LIMIT } from '../lib/console-shell';
import { IDEMPOTENCY_HEADER } from '../lib/idempotency';
import { call } from '../lib/problem';

// A04 stage B (MOD-00-ADM-03b): the shell's own reads. Notifications are read again every 30 s
// while the tab is visible and when it regains focus (GAP-MOD00-89: no stream event yet); the
// approvals chip is under ['approvals'], so the approval events read it again too.

/** The stream's fallback interval ([ADM §1.6], `ADMIN_STREAM_POLL_SECONDS`). */
export const SHELL_POLL_MS = 30_000;
/** One page of notices in the panel and on the page. */
export const NOTICE_PAGE = 25;

export const noticesQuery = (unread: boolean) =>
  queryOptions({
    queryKey: ['notifications', 'panel', unread],
    queryFn: () =>
      call(
        api.GET('/admin/v1/notifications', {
          params: { query: { limit: NOTICE_PAGE, ...(unread ? { unread: 'true' as const } : {}) } },
        }),
      ),
    refetchInterval: SHELL_POLL_MS,
    refetchOnWindowFocus: true,
    retry: false,
  });

export const noticePagesQuery = (unread: boolean) =>
  infiniteQueryOptions({
    queryKey: ['notifications', 'page', unread],
    queryFn: ({ pageParam }) =>
      call(
        api.GET('/admin/v1/notifications', {
          params: {
            query: {
              limit: NOTICE_PAGE,
              ...(unread ? { unread: 'true' as const } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    initialPageParam: '',
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    refetchInterval: SHELL_POLL_MS,
    refetchOnWindowFocus: true,
    retry: false,
  });

/** "N waiting for you" (GAP-MOD00-84): one page of the requests the admin may decide. */
export const waitingApprovalsQuery = queryOptions({
  queryKey: ['approvals', 'waiting-chip'],
  queryFn: () =>
    call(
      api.GET('/admin/v1/approvals', {
        params: { query: { tab: 'waiting', limit: APPROVALS_CHIP_LIMIT } },
      }),
    ),
  refetchInterval: SHELL_POLL_MS,
  refetchOnWindowFocus: true,
  retry: false,
});

export const searchQuery = (q: string) =>
  queryOptions({
    queryKey: ['search', q],
    queryFn: () => call(api.GET('/admin/v1/search', { params: { query: { q } } })),
    staleTime: SHELL_POLL_MS,
    retry: false,
  });

/**
 * Marks one notice read, or all of them. A mark changes only the admin's own read state, so a
 * fresh key per click is enough: sending it twice changes nothing.
 */
export const useMarkRead = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string | 'all'): Promise<void> => {
      const header = { [IDEMPOTENCY_HEADER]: crypto.randomUUID() };
      if (id === 'all') {
        await call(api.POST('/admin/v1/notifications/read-all', { params: { header } }));
        return;
      }
      await call(
        api.POST('/admin/v1/notifications/{notification_id}/read', {
          params: { path: { notification_id: id }, header },
        }),
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });
};

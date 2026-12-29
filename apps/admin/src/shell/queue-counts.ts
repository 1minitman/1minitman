import { QUEUE_COUNTS } from '@1minitman/contracts';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call } from '../lib/problem';
import { supportRefreshOf } from '../lib/support';

// A04's queue counts (MOD-00-ADM-03, P-0893; [ADM A04] "Badge review 14 · 3 overdue"): the open
// and overdue items of each review queue the admin may read, in the admin's scope, beside its
// navigation item. Read again on the stream's `queue.counts` (A12, A13, A14 publish it) and
// `case.updated` (A14), and every 60 s, which is all the safety desk (A15) and appeals (A16) get:
// neither publishes `queue.counts` yet.

export const QUEUE_COUNTS_POLL_MS = 60_000;
export const QUEUE_COUNTS_EVENTS = ['queue.counts', 'case.updated'] as const;

/** The navigation item each queue's count stands beside. */
export const QUEUE_PATHS: Record<(typeof QUEUE_COUNTS)[number]['queue'], string> = {
  badges: '/safety/badges',
  media: '/safety/media',
  cases: '/safety/cases',
  escalations: '/safety/desk',
  appeals: '/safety/appeals',
};

/** The permissions that read some queue: without one, nothing is asked. */
export const QUEUE_PERMISSIONS: readonly string[] = QUEUE_COUNTS.map((item) => item.permission);

export interface QueueCount {
  queue: (typeof QUEUE_COUNTS)[number]['queue'];
  open: number;
  overdue: number | null;
}

export const queueCountsQuery = queryOptions({
  queryKey: ['queue-counts'],
  queryFn: async () =>
    ((await call(api.GET('/admin/v1/queues/counts', {}))) as { items: QueueCount[] }).items,
  refetchInterval: QUEUE_COUNTS_POLL_MS,
  refetchOnWindowFocus: true,
  retry: false,
});

/** Each navigation path's count, for the queues the answer holds. */
export const countsByPath = (items: readonly QueueCount[]): Map<string, QueueCount> =>
  new Map(items.map((item) => [QUEUE_PATHS[item.queue], item]));

/** "14", or "14 · 3 overdue": overdue in words, never by colour alone ([ADM A04]). */
export const countText = (count: Pick<QueueCount, 'open' | 'overdue'>) =>
  count.overdue
    ? t('admin.shell.queue_count_overdue', { open: count.open, overdue: count.overdue })
    : t('admin.shell.queue_count', { open: count.open });

/** Whether a `queue.counts` message is the support inbox's (P-1202), which A04 does not count. */
const supportQueueEvent = (raw: unknown) =>
  typeof raw === 'string' && supportRefreshOf('queue.counts', raw) !== undefined;

/** Listens on the console's stream; returns nothing to clean up (the stream closes itself). */
export const listenForQueueCounts = (
  source: Pick<EventSource, 'addEventListener'>,
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
) => {
  for (const event of QUEUE_COUNTS_EVENTS) {
    source.addEventListener(event, (message) => {
      // P-1217: the support inbox's `queue.counts` (P-1202) is not one of A04's counts.
      if (event === 'queue.counts' && supportQueueEvent((message as MessageEvent<string>).data)) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: ['queue-counts'] });
    });
  }
};

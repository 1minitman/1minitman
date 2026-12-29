import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import {
  queueQuery,
  refreshIn,
  type MediaDetail,
  type MediaSearch,
  type RejectReason,
} from '../lib/media-moderation';
import { call } from '../lib/problem';
import { REVIEW_POLL_MS, reviewPollMs } from '../lib/review-refresh';

// A13's reads (MOD-04-ADM-01, P-0891). The queue reads again at once on the stream's media case
// events (P-1247), new cases and prompt answers included (P-1248), with a 120-second safety poll
// while the stream is live and 30 seconds otherwise. Preview links live 5 minutes and are never kept
// past that: a read older than 4 minutes is stale, and a card or preview whose link fails asks again.

export const MEDIA_QUEUE_POLL_MS = REVIEW_POLL_MS.down;
/** Read again before the 5-minute links run out. */
export const MEDIA_LINK_STALE_MS = 240_000;

export const mediaQueueQuery = (search: MediaSearch, cursor?: string, live = false) =>
  queryOptions({
    queryKey: ['safety', 'media', 'queue', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/media/queue', {
          params: { query: queueQuery(search, cursor) as never },
        }),
      ),
    // Every 30 seconds, sooner if a card's thumbnail link would run out first.
    refetchInterval: (query) => {
      const items = (query.state.data as { items?: { preview_expires_at?: string | null }[] })
        ?.items;
      const soonest = (items ?? [])
        .map((item) => refreshIn(item.preview_expires_at))
        .filter((ms): ms is number => ms !== false);
      return Math.min(reviewPollMs(live), ...soonest);
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
    gcTime: MEDIA_LINK_STALE_MS,
    retry: false,
  });

export const mediaDetailQuery = (id: string) =>
  queryOptions({
    queryKey: ['safety', 'media', 'detail', id],
    queryFn: () =>
      call(api.GET('/admin/v1/media/{id}', { params: { path: { id } } })) as Promise<MediaDetail>,
    // A preview link lives 5 minutes: read again just before it runs out (signed URL expired).
    refetchInterval: (query) => refreshIn(query.state.data?.preview?.expires_at),
    gcTime: MEDIA_LINK_STALE_MS,
    retry: false,
  });

/** The codes a reject takes (rule 17), from the API's catalogue, never a list of our own. */
export const rejectReasonsQuery = () =>
  queryOptions({
    queryKey: ['safety', 'media', 'reject-reasons'],
    queryFn: async () =>
      (
        (await call(api.GET('/admin/v1/media/reject-reasons', {}))) as {
          items: RejectReason[];
        }
      ).items,
    staleTime: 5 * 60_000,
    retry: false,
  });

import {
  LIKES_KINDS,
  LikesFilterSchema,
  LikesPageSchema,
  LikesSummarySchema,
  type LIKES_DIRECTIONS,
  type LIKES_SORTS,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { create } from 'zustand';
import { api, parseResponse } from './api';

/**
 * D7 Likes (MOD-07-MOB-06, P-0679): the likes received and sent, and the summary behind the
 * "new likes" line. A received like without `likes.see_who` comes `blurred`: its kind, its time
 * and a blurred image, never an identity (rule 19). The client shows exactly that.
 */

export type LikesDirection = (typeof LIKES_DIRECTIONS)[number];
export type LikesPage = z.infer<typeof LikesPageSchema>;
export type LikeItem = LikesPage['items'][number];
export type LikesSummary = z.infer<typeof LikesSummarySchema>;

export type LikesSort = (typeof LIKES_SORTS)[number];
export type LikesKind = (typeof LIKES_KINDS)[number];
/** D7F (P-0909): how the received likes are sorted and which kinds show. */
export type LikesFilter = z.infer<typeof LikesFilterSchema>;

/** Newest first, every kind: what D7 shows without a filter. */
export const DEFAULT_LIKES_FILTER: LikesFilter = { sort: 'new', kinds: [...LIKES_KINDS] };

/** Premium's sort and filter (rule 20; upsell D15 Premium). */
export const LIKES_FILTER_ENTITLEMENT = 'likes.sort_filter';

export const likesKey = (direction: LikesDirection, filter: LikesFilter | null = null) =>
  ['likes', direction, filter?.sort ?? '', filter?.kinds.join(',') ?? ''] as const;
export const LIKES_SUMMARY_KEY = ['likes', 'summary'] as const;

type Call = (
  path: string,
  init?: { params?: { query?: Record<string, string> }; body?: unknown },
) => Promise<{ data?: unknown }>;
export interface LikesClient {
  GET: Call;
  PUT: Call;
}

export interface LikesCalls {
  /** One page; the received likes sorted and filtered when a D7F filter is given. */
  page: (
    direction: LikesDirection,
    cursor?: string,
    filter?: LikesFilter | null,
  ) => Promise<LikesPage>;
  summary: () => Promise<LikesSummary>;
  /** `PUT /v1/me/likes-filter` (D7F; needs `likes.sort_filter`): the saved filter. */
  saveFilter: (filter: LikesFilter) => Promise<LikesFilter>;
}

export const createLikesCalls = (client: LikesClient): LikesCalls => ({
  page: async (direction, cursor, filter) =>
    parseResponse(
      LikesPageSchema,
      (
        await client.GET('/v1/likes', {
          params: {
            query: {
              direction,
              ...(cursor ? { cursor } : {}),
              ...(filter && direction === 'received'
                ? { sort: filter.sort, kinds: filter.kinds.join(',') }
                : {}),
            },
          },
        })
      ).data,
    ),
  summary: async () =>
    parseResponse(LikesSummarySchema, (await client.GET('/v1/likes/summary')).data),
  saveFilter: async (filter) =>
    parseResponse(
      LikesFilterSchema,
      (await client.PUT('/v1/me/likes-filter', { body: filter })).data,
    ),
});

export const likesCalls = createLikesCalls(api as unknown as LikesClient);

interface LikesFilterState {
  /** The filter applied this session; null shows D7 unfiltered. */
  filter: LikesFilter | null;
}

/**
 * D7F's filter for this session (P-0909). There is no read of the saved one, so after a restart D7
 * shows its default order and D7F opens on the defaults (a finding; coordinator, 23 Dec 2026).
 */
export const useLikesFilterStore = create<LikesFilterState>()(() => ({ filter: null }));

/** How many people the chosen kinds hold, from the summary's counts ("Show N people"). */
export const filteredCount = (summary: LikesSummary | undefined, kinds: readonly LikesKind[]) =>
  kinds.reduce((sum, kind) => sum + (summary?.counts[kind] ?? 0), 0);

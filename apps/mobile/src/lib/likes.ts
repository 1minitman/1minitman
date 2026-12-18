import { LikesPageSchema, LikesSummarySchema, type LIKES_DIRECTIONS } from '@1minitman/contracts';
import type { z } from 'zod';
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

export const likesKey = (direction: LikesDirection) => ['likes', direction] as const;
export const LIKES_SUMMARY_KEY = ['likes', 'summary'] as const;

type Call = (
  path: string,
  init?: { params?: { query?: Record<string, string> } },
) => Promise<{ data?: unknown }>;
export interface LikesClient {
  GET: Call;
}

export interface LikesCalls {
  page: (direction: LikesDirection, cursor?: string) => Promise<LikesPage>;
  summary: () => Promise<LikesSummary>;
}

export const createLikesCalls = (client: LikesClient): LikesCalls => ({
  page: async (direction, cursor) =>
    parseResponse(
      LikesPageSchema,
      (
        await client.GET('/v1/likes', {
          params: { query: cursor ? { direction, cursor } : { direction } },
        })
      ).data,
    ),
  summary: async () =>
    parseResponse(LikesSummarySchema, (await client.GET('/v1/likes/summary')).data),
});

export const likesCalls = createLikesCalls(api as unknown as LikesClient);

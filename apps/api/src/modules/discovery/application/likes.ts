import type { ServedRecorder } from './served-recorder';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import {
  signedPhoto,
  type PhotoVariantUrls,
} from '../../member-profile/application/photo-variants';
import {
  decodeLikesCursor,
  DEFAULT_LIKES_FILTER,
  encodeLikesCursor,
  LIKES_PAGE_SIZE,
  parseKinds,
  SEE_WHO_ENTITLEMENT,
  SORT_FILTER_ENTITLEMENT,
  SORT_FILTER_UPSELL,
  type LikesKind,
  type LikesSort,
} from '../domain/likes';
import { signCardPhoto, type CardPhotoSigner } from './shared-ports';

// `GET /v1/likes`, `GET /v1/likes/summary`, `PUT /v1/me/likes-filter` (MOD-07-API-06, P-0432;
// rules 19–21; TRX-246).

export interface LikeRow {
  /** The other member. */
  userId: string;
  nickname: string;
  age: number;
  mainPhotoMediaId: string | null;
  kind: LikesKind;
  createdAt: string;
  /** The reaction behind a received like or somewhat (null for a Direct Spec or a sent like). */
  reactionId: string | null;
}

export interface LikesFilter {
  sort: LikesSort;
  kinds: LikesKind[];
}

export interface LikesSummary {
  new_likes: number;
  counts: { like: number; somewhat: number; direct: number };
}

export interface LikesReader {
  savedFilter(memberId: string): Promise<LikesFilter | null>;
  /**
   * `v_likes_received` (people the member already reacted to are out) less blocked pairs,
   * inactive or hidden senders and senders restricted from discovery; with the total.
   */
  received(
    memberId: string,
    page: LikesFilter & { offset: number; limit: number },
  ): Promise<{ rows: LikeRow[]; total: number }>;
  /** The member's own live likes and somewhats, newest first, to visible members. */
  sent(
    memberId: string,
    page: { offset: number; limit: number },
  ): Promise<{ rows: LikeRow[]; total: number }>;
  /** Rule 21: `reactions.seen_by_target_at` on the received reactions the page showed. */
  markSeen(memberId: string, reactionIds: readonly string[]): Promise<void>;
  summary(memberId: string): Promise<LikesSummary>;
  saveFilter(memberId: string, filter: LikesFilter): Promise<void>;
}

/** The tab badge `badge:{user_id}` [DD §14], rebuilt on its next read. */
export interface UnreadBadge {
  clear(memberId: string): Promise<void>;
}

export interface LikesQuery {
  direction: 'received' | 'sent';
  sort?: LikesSort | undefined;
  kinds?: string | undefined;
  cursor?: string | undefined;
}

export type LikeItem =
  | {
      blurred: false;
      user_id: string;
      nickname: string;
      age: number;
      photo_url: string | null;
      /** P-1106: the main photo's media id and named sizes; null when `photo_url` is. */
      photo_media_id: string | null;
      photo_variants: PhotoVariantUrls | null;
      kind: LikesKind;
      created_at: string;
    }
  | { blurred: true; blurred_photo_url: string | null; kind: LikesKind; created_at: string };

export interface LikesPage {
  items: LikeItem[];
  count: number;
  next_cursor: string | null;
  has_more: boolean;
}

export interface Likes {
  list(memberId: string, query: LikesQuery): Promise<LikesPage>;
}

/** The summary and the filter: no card, so no photo signer. */
export interface LikesSettings {
  summary(memberId: string): Promise<LikesSummary>;
  saveFilter(memberId: string, filter: LikesFilter): Promise<LikesFilter>;
}

const refuseSortFilter = () =>
  new ProblemError('entitlement', {
    entitlement: SORT_FILTER_ENTITLEMENT,
    upsell: SORT_FILTER_UPSELL,
  });

const heldBy = async (entitlements: EntitlementResolver, memberId: string) => {
  const set: Readonly<Record<string, unknown>> =
    (await entitlements.resolve(memberId))?.entitlements ?? {};
  return {
    sortFilter: set[SORT_FILTER_ENTITLEMENT] === true,
    seeWho: set[SEE_WHO_ENTITLEMENT] === true,
  };
};

export const createLikes = (deps: {
  reader: LikesReader;
  signer: CardPhotoSigner;
  entitlements: EntitlementResolver;
  badge: UnreadBadge;
  /** A failed badge clear is reported here; the page stands. */
  onBadgeError?: (error: unknown) => void;
  /**
   * GAP-MOD07-20 (P-0775): the received likes shown with their identity join the served set, so
   * liking back from D7 is accepted. Blurred items carry no identity and are never added.
   */
  served?: ServedRecorder;
}): Likes => {
  const held = (memberId: string) => heldBy(deps.entitlements, memberId);
  // P-1106: the main photo with its media id and named sizes, all null when unsignable.
  const photo = (row: LikeRow) =>
    signedPhoto(row.mainPhotoMediaId, (mediaId) => signCardPhoto(deps.signer, row.userId, mediaId));
  const sharp = async (row: LikeRow): Promise<LikeItem> => {
    const signed = await photo(row);
    return {
      blurred: false,
      user_id: row.userId,
      nickname: row.nickname,
      age: row.age,
      photo_url: signed.url,
      photo_media_id: signed.mediaId,
      photo_variants: signed.variants,
      kind: row.kind,
      created_at: row.createdAt,
    };
  };

  return {
    /**
     * Rule 19: without `likes.see_who` a received like is the kind, the time and a blurred image
     * only; the blurred rendition does not exist yet, so its URL is null (GAP-MOD07-31). Rule 20:
     * `sort` and `kinds` need `likes.sort_filter` (403, upsell Premium); with it, what is not asked
     * comes from the saved filter. Rule 21: the received reactions shown are marked seen and the
     * tab badge is cleared after.
     */
    async list(memberId, query) {
      const { sortFilter, seeWho } = await held(memberId);
      if ((query.sort !== undefined || query.kinds !== undefined) && !sortFilter) {
        throw refuseSortFilter();
      }
      const offset = query.cursor === undefined ? 0 : decodeLikesCursor(query.cursor);
      if (offset === null) {
        throw new ProblemError('validation', {
          errors: [{ path: 'cursor', code: 'invalid_format', message: 'Unknown cursor' }],
        });
      }
      const page = { offset, limit: LIKES_PAGE_SIZE };
      let rows: LikeRow[];
      let total: number;
      let items: LikeItem[];
      if (query.direction === 'sent') {
        ({ rows, total } = await deps.reader.sent(memberId, page));
        items = await Promise.all(rows.map(sharp));
      } else {
        const saved = sortFilter ? await deps.reader.savedFilter(memberId) : null;
        const base = saved ?? DEFAULT_LIKES_FILTER;
        const filter: LikesFilter = {
          sort: query.sort ?? base.sort,
          kinds: query.kinds !== undefined ? parseKinds(query.kinds) : base.kinds,
        };
        ({ rows, total } = await deps.reader.received(memberId, { ...filter, ...page }));
        if (seeWho)
          await deps.served?.record(
            memberId,
            rows.map((row) => row.userId),
          );
        items = seeWho
          ? await Promise.all(rows.map(sharp))
          : rows.map((row) => ({
              blurred: true,
              blurred_photo_url: null,
              kind: row.kind,
              created_at: row.createdAt,
            }));
        const seen = rows.flatMap((row) => (row.reactionId ? [row.reactionId] : []));
        if (seen.length > 0) await deps.reader.markSeen(memberId, seen);
        try {
          await deps.badge.clear(memberId);
        } catch (error) {
          deps.onBadgeError?.(error);
        }
      }
      const more = offset + rows.length < total;
      return {
        items,
        count: total,
        next_cursor: more ? encodeLikesCursor(offset + rows.length) : null,
        has_more: more,
      };
    },
  };
};

/** Rule 20: saving the filter needs `likes.sort_filter`; the summary is everyone's. */
export const createLikesSettings = (deps: {
  reader: LikesReader;
  entitlements: EntitlementResolver;
}): LikesSettings => ({
  summary: (memberId) => deps.reader.summary(memberId),
  async saveFilter(memberId, filter) {
    if (!(await heldBy(deps.entitlements, memberId)).sortFilter) throw refuseSortFilter();
    await deps.reader.saveFilter(memberId, filter);
    return filter;
  },
});

// Likes, the likes filter and the match read (MOD-07-API-06, P-0432; rules 19–21).

export const LIKES_SORTS = ['new', 'near', 'specs'] as const;
export type LikesSort = (typeof LIKES_SORTS)[number];
export const LIKES_KINDS = ['like', 'somewhat', 'direct'] as const;
export type LikesKind = (typeof LIKES_KINDS)[number];

/** The filter a member has before saving one, and the one used without `likes.sort_filter`. */
export const DEFAULT_LIKES_FILTER: { sort: LikesSort; kinds: LikesKind[] } = {
  sort: 'new',
  kinds: [...LIKES_KINDS],
};

/** Rule 20 [OD-31]: sort and filter are Premium and Gold. */
export const SORT_FILTER_ENTITLEMENT = 'likes.sort_filter';
export const SORT_FILTER_UPSELL = 'D15?plan=premium';
/** Rule 19: without it a received like is blurred, never an identity [TR §9]. */
export const SEE_WHO_ENTITLEMENT = 'likes.see_who';

/** One page of a likes grid (not in a source: TRX-246). */
export const LIKES_PAGE_SIZE = 20;

/** `kinds=like,somewhat` → the distinct kinds, in the catalogue's order. */
export const parseKinds = (value: string): LikesKind[] => {
  const asked = new Set(value.split(','));
  return LIKES_KINDS.filter((kind) => asked.has(kind));
};

/** An opaque page cursor: the offset of the next page. */
export const encodeLikesCursor = (offset: number): string =>
  Buffer.from(`o:${offset}`).toString('base64url');

/** The offset in a cursor, or null when it is not one of ours. */
export const decodeLikesCursor = (cursor: string): number | null => {
  const match = /^o:(\d{1,9})$/.exec(Buffer.from(cursor, 'base64url').toString());
  return match ? Number(match[1]) : null;
};

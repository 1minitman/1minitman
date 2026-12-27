import type { PhotoVariantsSchema } from '@1minitman/contracts';
import type { z } from 'zod';

type Variants = z.infer<typeof PhotoVariantsSchema>;

/** The sizes the API offers beside a photo (P-1106): a circle, a card, the full rendition. */
export type PhotoSize = 'avatar' | 'card' | 'full';

/**
 * The URL to load for a photo shown at `size` (P-1104, survey P-1097 item 3b): the named size
 * when the API has it, else the photo's own URL (a photo processed before the sizes existed, or a
 * size the media pipeline does not make). Null when there is no photo.
 */
export const photoUri = (
  url: string | null | undefined,
  variants: Variants | null | undefined,
  size: PhotoSize,
): string | null => variants?.[size] ?? url ?? null;

/**
 * A disk-cache key that survives the URL being signed again (item 3c): the photo's media id and
 * the size loaded. Undefined without a media id, so the URL is the key, as before.
 */
export const photoCacheKey = (
  mediaId: string | null | undefined,
  variants: Variants | null | undefined,
  size: PhotoSize,
): string | undefined =>
  mediaId ? `${mediaId}:${variants?.[size] ? size : 'original'}` : undefined;

/** RemoteImage props for a photo shown in a circle (P-1104), or null with no photo. */
export const avatar = (
  url: string | null | undefined,
  variants: Variants | null | undefined,
  mediaId: string | null | undefined,
): { uri: string; cacheKey?: string } | null => {
  const uri = photoUri(url, variants, 'avatar');
  if (!uri) return null;
  const cacheKey = photoCacheKey(mediaId, variants, 'avatar');
  return cacheKey ? { uri, cacheKey } : { uri };
};

/** The same for a card-shaped member (`photo_url`, `photo_variants`, `photo_media_id`). */
export const avatarOf = (member: {
  photo_url: string | null;
  photo_variants?: Variants | null;
  photo_media_id?: string | null;
}) => avatar(member.photo_url, member.photo_variants, member.photo_media_id);

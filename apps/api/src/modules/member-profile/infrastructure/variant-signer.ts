import type { ObjectStorage } from '../../../platform/storage/port';
import type { PhotoVariant } from '../application/photo-variants';

export {
  PHOTO_VARIANTS,
  signEach,
  signedPhoto,
  signPhotoVariants,
  type PhotoVariant,
  type PhotoVariantUrls,
  type SignedWithVariants,
} from '../application/photo-variants';

// Short-lived signed GETs for processed media (MOD-04-API-followup-variant-url-signer, P-0407,
// TRX-219; GAP-MOD05-14). Only renditions in the variants bucket are ever signed, from the keys
// `media.process` wrote into `media_assets.variants`: never `storage_key`, never the quarantine
// bucket, whose upload still carries EXIF and GPS. The response type is signed into the URL.

/** [ADM A01]: a console link lives at most 5 minutes, whatever the key says. */
export const ADMIN_URL_MAX_SECONDS = 300;
/** The seeded `media.variant_url_ttl_seconds`, used when the key has no value. */
export const DEFAULT_VARIANT_URL_SECONDS = 300;

/**
 * P-1396 (TRX-1171): the link life as a live setting (P-1003), so signing reads memory, never the
 * config cache: the signer runs inside member and admin transactions (profile, media, prompts,
 * chat media, Member 360, report evidence), which must not wait on Redis or the pool. The bounds
 * are `urlSeconds`'.
 */
export const VARIANT_URL_SETTINGS = {
  'media.variant_url_ttl_seconds': { fallback: DEFAULT_VARIANT_URL_SECONDS, min: 60, max: 3600 },
} as const;
/** The rendition the face matcher and moderator saw (MOD-04-WRK-01, `variants.review`). */
export const DEFAULT_RENDITIONS = ['review'] as const;
/**
 * The blurred rendition only (P-0445, TRX-248; GAP-MOD07-31): pass it as `prefer` where a member
 * may not see the sharp photo. It never falls back to `review`, so a photo processed before the
 * blurred rendition existed signs to null, never to a sharp image.
 */
export const BLURRED_RENDITIONS = ['blurred'] as const;

/** `u/<user>/<media>/<name>`: the layout `media.process` writes (MOD-04-WRK-01). */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MEDIA_TYPE = /^(image|video|audio)\/[a-z0-9.+-]+$/;

export interface SignedVariant {
  url: string;
  mime_type: string;
  expires_at: string;
}

export interface VariantSigner {
  /**
   * The first of `prefer` present in `variants` (default `review`), signed for the member's own
   * reads (the key's lifetime) or the console (at most 5 minutes). Null when none is there (still
   * processing), or when the entry is not a rendition of this member's media. With `variant`
   * (P-1106) only `variants.<variant>` is signed, never another rendition: null when the asset has
   * no such size (processed before the sizes existed).
   */
  sign(input: {
    variants: unknown;
    userId: string;
    mediaId: string;
    audience: 'member' | 'admin';
    prefer?: readonly string[];
    variant?: PhotoVariant;
  }): Promise<SignedVariant | null>;
}

/** The entry's key, only when it is one of this member's media in the variants layout. */
export const variantKeyOf = (
  entry: unknown,
  userId: string,
  mediaId: string,
): { key: string; mime: string } | null => {
  if (!entry || typeof entry !== 'object') return null;
  const { key, mime } = entry as { key?: unknown; mime?: unknown };
  if (typeof key !== 'string' || typeof mime !== 'string' || !MEDIA_TYPE.test(mime)) return null;
  const layout = new RegExp(`^u/${UUID}/${UUID}/[A-Za-z0-9._-]{1,80}$`);
  if (!layout.test(key) || !key.startsWith(`u/${userId}/${mediaId}/`)) return null;
  return { key, mime };
};

/** A whole number of seconds between 60 and 3600 from the key, else the seed. */
export const urlSeconds = (value: unknown, audience: 'member' | 'admin'): number => {
  const seconds =
    typeof value === 'number' && Number.isInteger(value) && value >= 60 && value <= 3600
      ? value
      : DEFAULT_VARIANT_URL_SECONDS;
  return audience === 'admin' ? Math.min(seconds, ADMIN_URL_MAX_SECONDS) : seconds;
};

export const createVariantSigner = ({
  storage,
  ttlSeconds,
}: {
  storage: Pick<ObjectStorage, 'presignDownload'>;
  /** `media.variant_url_ttl_seconds`, read per call. */
  ttlSeconds: () => Promise<unknown>;
}): VariantSigner => ({
  async sign({ variants, userId, mediaId, audience, prefer = DEFAULT_RENDITIONS, variant }) {
    if (!variants || typeof variants !== 'object') return null;
    const record = variants as Record<string, unknown>;
    for (const name of variant ? [variant] : prefer) {
      const found = variantKeyOf(record[name], userId, mediaId);
      if (!found) continue;
      const link = storage.presignDownload(
        { bucket: 'variants', key: found.key },
        {
          expiresInSeconds: urlSeconds(await ttlSeconds(), audience),
          responseContentType: found.mime,
        },
      );
      return { url: link.url, mime_type: found.mime, expires_at: link.expiresAt.toISOString() };
    }
    return null;
  },
});

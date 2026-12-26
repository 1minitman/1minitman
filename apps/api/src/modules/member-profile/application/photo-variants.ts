// P-1106 (TRX-880): a profile photo's named sizes, signed beside its main URL. Pure helpers the
// card and chat services share; the signing itself is the variant signer's (infrastructure).

/**
 * A profile photo's named sizes (P-1106, TRX-880): `media.process` stores each as
 * `variants.<name>` (avatar 256 x 256, card 720 x 960, full). A photo processed before has none.
 */
export const PHOTO_VARIANTS = ['avatar', 'card', 'full'] as const;
export type PhotoVariant = (typeof PHOTO_VARIANTS)[number];
/** A photo's named sizes, signed; each null when the asset has no such rendition. */
export type PhotoVariantUrls = Record<PhotoVariant, string | null>;

/**
 * The named sizes beside a photo's main URL (P-1106): `sign(variant)` signs one size. Callers ask
 * only for a photo whose main URL was signed; a photo that was not has no variants either.
 */
export const signPhotoVariants = async (
  sign: (variant: PhotoVariant) => Promise<string | null>,
): Promise<PhotoVariantUrls> => {
  const [avatar = null, card = null, full = null] = await Promise.all(PHOTO_VARIANTS.map(sign));
  return { avatar, card, full };
};

/** A photo's main URL with its named sizes, signed together (P-1106). */
export interface SignedWithVariants {
  url: string;
  variants: PhotoVariantUrls;
}

/**
 * For a signer with no one-check path (a fake, a signer without storage): the main rendition,
 * then each size by its own call. Null when the main does not sign.
 */
export const signEach = async (
  sign: (variant?: PhotoVariant) => Promise<string | null>,
): Promise<SignedWithVariants | null> => {
  const url = await sign();
  if (!url) return null;
  return { url, variants: await signPhotoVariants(sign) };
};

/**
 * A member's photo as the cards show it (P-1106): the main URL, and with it the media id and the
 * named sizes; all null when there is no photo or the main rendition is not signable. `signAll`
 * signs the main and the sizes of one photo together (one shown/approved check).
 */
export const signedPhoto = async (
  mediaId: string | null,
  signAll: (mediaId: string) => Promise<SignedWithVariants | null>,
): Promise<{
  url: string | null;
  mediaId: string | null;
  variants: PhotoVariantUrls | null;
}> => {
  const signed = mediaId ? await signAll(mediaId) : null;
  if (!mediaId || !signed) return { url: null, mediaId: null, variants: null };
  return { url: signed.url, mediaId, variants: signed.variants };
};

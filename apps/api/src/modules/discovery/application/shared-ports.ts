import {
  signEach,
  type PhotoVariant,
  type PhotoVariantUrls,
  type SignedWithVariants,
} from '../../member-profile/application/photo-variants';

// Ports the discovery routes share (MOD-07). MOD-07-API-04 (P-0430) adds `RestrictionCheck`;
// P-0428 (the deck) adds `CardPhotoSigner` and `SpecConsent` here.

/** `account_restrictions.scope` values, as the `ck_restr_scope` CHECK allows them. */
export type RestrictionScope =
  'new_conversations' | 'direct_specs' | 'group_posts' | 'discovery' | 'spotlight';

/** Whether the member has a live restriction whose scope contains `scope`. */
export interface RestrictionCheck {
  restrictedFrom(memberId: string, scope: RestrictionScope): Promise<boolean>;
}

// MOD-07-API-02 (P-0428): the deck's shared ports, for pieces on stacks not merged yet; their
// adapters are wired by the follow-up, and the routes that need them stay docs-only until then.

/**
 * MOD-04's variant signer (#400, TRX-219): a short-lived GET for a member's processed photo, from
 * the variants bucket only; null when the asset has no signable rendition. With `variant`
 * (P-1106, TRX-880) that named size only, null when the asset has none.
 */
export interface CardPhotoSigner {
  sign(input: {
    userId: string;
    mediaId: string;
    variant?: PhotoVariant;
  }): Promise<{ url: string; expiresAt: string } | null>;
  /**
   * P-1106: the main rendition and the three named sizes after one shown/approved check (the
   * variants read once, each signed in memory). Null when the main does not sign; a size the
   * asset lacks is null. Absent on a signer without that path: {@link signCardPhoto} falls back.
   */
  signWithVariants?(input: { userId: string; mediaId: string }): Promise<{
    main: { url: string; expiresAt: string };
    variants: PhotoVariantUrls;
  } | null>;
}

/**
 * A card's photo with its named sizes (P-1106): one check through `signWithVariants` when the
 * signer has it, else the main and each size by `sign`.
 */
export const signCardPhoto = async (
  signer: CardPhotoSigner,
  userId: string,
  mediaId: string,
): Promise<SignedWithVariants | null> => {
  if (signer.signWithVariants) {
    const signed = await signer.signWithVariants({ userId, mediaId });
    return signed ? { url: signed.main.url, variants: signed.variants } : null;
  }
  return signEach(
    async (variant) =>
      (await signer.sign({ userId, mediaId, ...(variant ? { variant } : {}) }))?.url ?? null,
  );
};

/**
 * Consent for sensitive option sets (`option_sets.needs_consent`; migration 0054's consent check,
 * which the adapter calls): which sets need a consent, and whether a member holds it now.
 */
export interface SpecConsent {
  /** `needs_consent` by option-set key, for the sets that need one. */
  sensitiveSets(): Promise<ReadonlyMap<string, string>>;
  hasConsent(memberId: string, kind: string): Promise<boolean>;
}

/**
 * The coordinator's guard on sensitive specs (12 Dec 2026): of `<set_key>:<option_key>` keys, a
 * key of a set that needs consent is kept only while both members hold that consent now; any
 * other key is kept. Callers pass only keys both members share, so a candidate's answer the viewer
 * does not share is never shown.
 */
export const visibleSpecKeys = async (
  consent: SpecConsent,
  viewerId: string,
  otherId: string,
  keys: readonly string[],
): Promise<string[]> => {
  const sensitive = await consent.sensitiveSets();
  const kept: string[] = [];
  for (const key of keys) {
    const kind = sensitive.get(key.split(':')[0] ?? '');
    if (
      kind === undefined ||
      ((await consent.hasConsent(viewerId, kind)) && (await consent.hasConsent(otherId, kind)))
    ) {
      kept.push(key);
    }
  }
  return kept;
};

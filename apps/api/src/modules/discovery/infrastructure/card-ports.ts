import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import {
  signPhotoVariants,
  type VariantSigner,
} from '../../member-profile/infrastructure/variant-signer';
import type { CardPhotoSigner, SpecConsent } from '../application/shared-ports';

// The cards' shared adapters (MOD-07-API-02's wiring follow-up, P-0618; TRX-403): the photo signer
// over MOD-04's variant signer (#400, TRX-219), and the consent port, which defers to the consent
// check `shared_spec_keys()` already makes in the database. The spec profile, the likes list and the match views use both; the deck
// (P-0621) will too.

/**
 * A card's photo: the processed rendition of `mediaId`, signed for a member to read. Null when the
 * asset is not an active, approved, shown photo of `userId`, when nothing is processed yet, or
 * without storage (`signer` absent, as in an environment with no buckets). With `variant` (P-1106)
 * the same checks, then only that named size is signed: null when the asset has none.
 * `signWithVariants` makes the one check and signs the main and all three sizes from it.
 *
 * Callers pass only a photo their own reader returned under the viewer's row security
 * (`media_assets_shown_read`, `visibleToViewer`). The port carries no viewer, so the variants are
 * read in the owner's context, and the same conditions are checked again here: an id that is not
 * that member's shown photo signs to null.
 *
 * `member_profile_shown()` of the policy is left out on purpose: in the owner's context it would test
 * the owner's own profile, not the viewer's view of it. Whether the viewer may see the member
 * (hidden, paused, blocked) was already decided by the caller's reader under the viewer's row
 * security; a second, owner-side check would wrongly blank cards the reader allowed.
 */
export const variantCardPhotoSigner = (
  database: Database,
  signer: VariantSigner | undefined,
): CardPhotoSigner => {
  /** The asset's `variants` when it is a shown, approved, active photo of `userId`; one query. */
  const shownVariants = async (userId: string, mediaId: string) => {
    const [row] = (await withMemberTx(database, userId, (tx) =>
      tx.execute(sql`
        SELECT a.variants FROM media_assets a
         WHERE a.id = ${mediaId}::uuid AND a.user_id = ${userId}::uuid
           AND a.status = 'active' AND a.moderation_status = 'approved' AND a.deleted_at IS NULL
           AND (EXISTS (SELECT 1 FROM profile_media pm
                         WHERE pm.media_id = a.id AND pm.user_id = a.user_id
                           AND pm.hidden_reason IS NULL)
                OR EXISTS (SELECT 1 FROM prompt_answers pa
                            WHERE pa.media_id = a.id AND pa.user_id = a.user_id
                              AND pa.moderation_status = 'approved' AND pa.removed_at IS NULL))`),
    )) as unknown as { variants: unknown }[];
    return row ?? null;
  };
  return {
    async sign({ userId, mediaId, variant }) {
      if (!signer) return null;
      const row = await shownVariants(userId, mediaId);
      if (!row) return null;
      const signed = await signer.sign({
        variants: row.variants,
        userId,
        mediaId,
        audience: 'member',
        ...(variant ? { variant } : {}),
      });
      return signed ? { url: signed.url, expiresAt: signed.expires_at } : null;
    },
    // P-1106: one shown/approved check, then the main and the three sizes signed in memory.
    async signWithVariants({ userId, mediaId }) {
      if (!signer) return null;
      const row = await shownVariants(userId, mediaId);
      if (!row) return null;
      const input = { variants: row.variants, userId, mediaId, audience: 'member' as const };
      const main = await signer.sign(input);
      if (!main) return null;
      const variants = await signPhotoVariants(
        async (variant) => (await signer.sign({ ...input, variant }))?.url ?? null,
      );
      return { main: { url: main.url, expiresAt: main.expires_at }, variants };
    },
  };
};

/**
 * Consent for sensitive option sets, as the guarded database already applies it. The readers take
 * their shared keys from `shared_spec_keys()` (migration 0123, TRX-306), which returns a key of a
 * set that needs consent only on a live full match of the two, while both hold that consent now
 * (checked inside that definer); otherwise it returns no such key. Since migration
 * 0077 no API code reads another member's consent state (TRX-252), so this port names no sensitive
 * set and the services' own filter (`visibleSpecKeys`) keeps what the database returned. A reader
 * that does not take its keys from `shared_spec_keys()` must not use this port.
 */
export const databaseAppliedSpecConsent = (): SpecConsent => ({
  sensitiveSets: () => Promise.resolve(new Map()),
  hasConsent: () => Promise.resolve(false),
});

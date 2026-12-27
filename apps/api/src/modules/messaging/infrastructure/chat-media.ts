import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type {
  PhotoVariant,
  PhotoVariantUrls,
  VariantSigner,
} from '../../member-profile/infrastructure/variant-signer';
import type { ChatSigner, SignedMedia } from '../application/chat-ports';

// The chat media signer (P-0809, TRX-584; GAP-MOD08-25, GAP-MOD08-55). Since 0077 the member API
// cannot read another member's chat attachment, so `chat_media_variants()` (migration 0230; 0247
// adds a voice note's duration, P-0862) answers the renditions of only those the viewer may see. That means a live message's attachment,
// sent by its owner, in a conversation the viewer takes part in and has not hidden, or the owner's
// voice note in the viewer's intro session. The asset must be active, approved and not deleted, and
// is never answered across a block. #400's variant signer then signs the `review` rendition, never
// `storage_key`. An id not answered signs to null.

export type SignChatMedia = (
  tx: Tx,
  viewerId: string,
  mediaIds: readonly string[],
) => Promise<ReadonlyMap<string, SignedMedia>>;

const NONE: ReadonlyMap<string, SignedMedia> = new Map();

/** Signs inside the caller's member transaction (the intro reads, which already hold one). */
export const chatMediaSigning =
  (signer: VariantSigner | undefined): SignChatMedia =>
  async (tx, viewerId, mediaIds) => {
    const ids = [...new Set(mediaIds)];
    if (!signer || ids.length === 0) return NONE;
    const rows = await tx.execute<{
      media_id: string;
      user_id: string;
      variants: unknown;
      duration_ms: number | null;
    }>(sql`
      SELECT media_id::text AS media_id, user_id::text AS user_id, variants, duration_ms
        FROM chat_media_variants(${viewerId}::uuid, ${`{${ids.join(',')}}`}::uuid[])`);
    const signed = new Map<string, SignedMedia>();
    for (const row of rows) {
      const link = await signer.sign({
        variants: row.variants,
        userId: row.user_id,
        mediaId: row.media_id,
        audience: 'member',
      });
      if (link) {
        signed.set(row.media_id, {
          url: link.url,
          expiresAt: link.expires_at,
          durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
        });
      }
    }
    return signed;
  };

/** A shown profile photo, signed (the cards' photo signer, P-0618: MOD-07's `variantCardPhotoSigner`). */
export interface ShownPhotoSigner {
  sign(input: {
    userId: string;
    mediaId: string;
    variant?: PhotoVariant;
  }): Promise<{ url: string } | null>;
  /** P-1106: the main and the three sizes after one shown/approved check (the cards' signer). */
  signWithVariants?(input: {
    userId: string;
    mediaId: string;
  }): Promise<{ main: { url: string }; variants: PhotoVariantUrls } | null>;
}

/**
 * The chat reads' and the send's signer. `photo` (P-0825, TRX-599; GAP-MOD08-62) signs the other
 * member's main photo through the cards' photo signer. The readers give a photo id only when the
 * viewer may see it (0071's `v_chat_list` and 0077's `media_assets_shown_read`: no id for a hidden
 * profile, a block, or a photo no longer active and approved), and the cards' signer signs only a
 * shown photo, so a hidden, blocked or removed photo signs to null.
 */
export const postgresChatSigner = (
  database: Database,
  signer: VariantSigner | undefined,
  photos?: ShownPhotoSigner,
): ChatSigner => {
  const sign = chatMediaSigning(signer);
  return {
    photo: async (input) => (photos ? ((await photos.sign(input))?.url ?? null) : null),
    // P-1106: through the cards' one-check path when the photo signer has it.
    ...(photos?.signWithVariants
      ? {
          photoWithVariants: async (input: { userId: string; mediaId: string }) => {
            const signed = await photos.signWithVariants!(input);
            return signed ? { url: signed.main.url, variants: signed.variants } : null;
          },
        }
      : {}),
    attachments: (viewerId, mediaIds) =>
      !signer || mediaIds.length === 0
        ? Promise.resolve(NONE)
        : withMemberTx(database, viewerId, (tx) => sign(tx, viewerId, mediaIds)),
  };
};
